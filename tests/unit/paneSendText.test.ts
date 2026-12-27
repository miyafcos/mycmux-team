import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleSocketCommand, resetPaneMessageDraftsForTests, waitForPaneAgent } from "../../src/components/layout/socketCommands";
import { terminalSizeCache } from "../../src/components/terminal/terminalCache";
import { runIntervention } from "../../src/components/dashboard/interventionRouting";
import type { LiveSessionBrief } from "../../src/lib/livebrief";
import { sampleSeat } from "../helpers/sampleSeat";
import { forgetSessionDraft, observeSessionInput } from "../../src/lib/inputLineDraft";
import cliScreens from "../fixtures/liveTail/cliScreens.json";
import { rowsOf } from "./fixtures/askDialog";
import { buildComposerPayload } from "../../src/lib/composerSend";
import { replacePtyReadOwners } from "../../src/lib/ptyReadGeneration";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import type { Pane, PaneTab, Workspace } from "../../src/types";

const ipcMocks = vi.hoisted(() => ({
  readAgentSessionMappings: vi.fn(),
  noteNamingText: vi.fn().mockResolvedValue(undefined),
  resolveLocalPathLinks: vi.fn(),
  getSessionInputRevision: vi.fn(),
  writeToSession: vi.fn(),
  writeToSessionGuarded: vi.fn(),
  getSessionScrollback: vi.fn(),
}));
const terminalBufferMocks = vi.hoisted(() => ({
  getTerminalBufferLines: vi.fn(),
  hasTerminalBuffer: vi.fn(),
  hasMountedTerminal: vi.fn(),
}));
const headlessBufferMocks = vi.hoisted(() => ({
  getHeadlessBufferLines: vi.fn(),
}));
const messageMocks = vi.hoisted(() => ({ sendIntervention: vi.fn(), preparePaneMessage: vi.fn(), writePaneMessage: vi.fn(), verifyPaneMessage: vi.fn() }));
vi.mock("../../src/lib/livebrief", async (original) => ({
  ...await original<typeof import("../../src/lib/livebrief")>(), ...messageMocks,
  // The backend always tells when Enter came last. A test that does not say means that nothing was typed since.
  preparePaneMessage: async (...args: unknown[]) => {
    const prepared = await messageMocks.preparePaneMessage(...args);
    if (!prepared?.guard?.inputRevision || "lastEnterRevision" in prepared.guard) return prepared;
    return { ...prepared, guard: { ...prepared.guard, lastEnterRevision: prepared.guard.inputRevision } };
  },
}));

vi.mock("../../src/lib/ipc", () => ipcMocks);
vi.mock("../../src/components/terminal/XTermWrapper", () => ({ ...terminalBufferMocks, isTerminalParsingCurrentOutput: (id: string) => terminalBufferMocks.hasTerminalBuffer(id, true) }));
vi.mock("../../src/components/terminal/headlessBuffer", () => ({
  ...headlessBufferMocks,
  readHeadlessBufferLines: async (id: string, load: () => Promise<unknown>, lines: number, size: unknown) => (
    headlessBufferMocks.getHeadlessBufferLines(id, await load(), lines, size)
  ),
}));

const sessionId = "send-session";
const observed995JapaneseText = "送信確認".repeat(248) + "確認";

function workspace(): Workspace {
  const tab: PaneTab = {
    id: "send-tab",
    sessionId,
    agentId: "shell-starter",
    type: "terminal",
  };
  const pane: Pane = {
    id: "send-pane",
    agentId: tab.agentId,
    sessionId,
    tabs: [tab],
    activeTabId: tab.id,
  };
  return {
    id: "send-workspace",
    name: "Send workspace",
    gridTemplateId: "1x1",
    status: "running",
    createdAt: 1,
    panes: [pane],
    splitColumns: [[pane.id]],
  };
}

function mountRunningWorkspace(ws: Workspace) {
  usePaneMetadataStore.setState({ volatileMetadata: {} });
  useWorkspaceListStore.setState({ workspaces: [ws] });
  for (const tab of ws.panes[0].tabs) {
    if (tab.sessionId && tab.agentKind) usePaneMetadataStore.getState().setLiveAgent(tab.sessionId, tab.agentKind, true);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} });
  vi.clearAllMocks();
  messageMocks.preparePaneMessage.mockImplementation(async (id: string, agentMessage: boolean) => {
    const attention = useSessionAttentionStore.getState().attentionBySession[id];
    return { guard: { sessionId: id, sessionEpoch: attention?.sessionEpoch ?? 5,
      sessionRevision: attention?.sessionRevision ?? 11, attentionId: attention?.attentionId ?? null,
      inputRevision: 7, agentMessage }, reason: null };
  });
  // The fake native transport records the same physical writes as the shell
  // tests below; separate regressions assert guard calls and rejection behavior.
  messageMocks.writePaneMessage.mockImplementation(async (guard, data, submit) => {
    if (useSessionAttentionStore.getState().attentionBySession[guard.sessionId]) {
      return ipcMocks.writeToSessionGuarded(guard.sessionId, data, guard.attentionId,
        guard.sessionEpoch, guard.sessionRevision, guard.inputRevision + Number(submit));
    }
    await ipcMocks.writeToSession(guard.sessionId, data);
    return { sent: true, reason: null };
  });
  messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: false, matchedEventId: null });
  ipcMocks.getSessionInputRevision.mockImplementation(async () => {
    const lastWrite = messageMocks.writePaneMessage.mock.calls.at(-1);
    return lastWrite ? lastWrite[0].inputRevision + Number(lastWrite[2]) + 1 : 7;
  });
  ipcMocks.writeToSession.mockResolvedValue(undefined);
  ipcMocks.resolveLocalPathLinks.mockImplementation(async (paths: string[]) =>
    paths.map(existingPrefix => ({ existingPrefix, isDir: false })));
  ipcMocks.writeToSessionGuarded.mockResolvedValue({ sent: true, reason: null });
  terminalBufferMocks.hasTerminalBuffer.mockReturnValue(true);
  terminalBufferMocks.hasMountedTerminal.mockReturnValue(true);
  useWorkspaceListStore.setState({
    workspaces: [workspace()],
    activeWorkspaceId: "send-workspace",
    lastActivePaneByWorkspace: {},
  });
});

afterEach(() => {
  // The next test reuses this PTY ID. Clearing the store rows alone leaves its CLI history.
  usePaneMetadataStore.getState().removeMetadata(sessionId);
  resetPaneMessageDraftsForTests();
  vi.useRealTimers();
  useSessionAttentionStore.getState().resetForTests();
});

async function flushSendTimers(): Promise<void> {
  // The first command dynamically imports the mocked IPC/buffer modules before
  // scheduling its polls. Advance more than once so those microtasks can settle.
  for (let pass = 0; pass < 3; pass += 1) {
    await vi.advanceTimersByTimeAsync(10_000);
  }
}

describe("Claude image paste", () => {
  const image = "look\nC:\\Album\\photo.png";
  const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
  function target(kind: "claude" | "claude-codex" | "codex" | "grok" | "shell" = "claude") {
    const ws = workspace();
    if (kind !== "shell") ws.panes[0].tabs[0].agentKind = kind;
    mountRunningWorkspace(ws);
  }
  const writes = () => ipcMocks.writeToSession.mock.calls.map(([, data]) => data);
  function send(text = paste(image), expiresAt?: number) {
    return handleSocketCommand("pane.send_text", { sessionId, text, enter: true }, expiresAt === undefined ? undefined : {
      context: { command: "pane.send_text", receivedAt: Date.now(), deadline: expiresAt }, expiresAt,
    });
  }
  // Finish the initial dynamic imports without advancing the fake clock.
  async function start() {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
  }
  beforeEach(() => {
    target();
    terminalBufferMocks.getTerminalBufferLines.mockReset();
  });
  afterEach(flushSendTimers);

  it.each(["claude", "claude-codex"] as const)("waits through Pasting and a wrapped marker on %s", async kind => {
    target(kind);
    let rows = ["[Image #3]", "prompt"];
    terminalBufferMocks.getTerminalBufferLines.mockImplementation((_id, count) => rows.slice(-count));
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const result = send();
    await start();
    expect(writes()).toEqual([paste(image)]);
    rows = ["[Image #3]", "Pasting…"];
    await vi.advanceTimersByTimeAsync(4300);
    expect(writes()).toEqual([paste(image)]);
    rows = ["[Image #3]", "[Ima", "ge  # 4]", ...Array(30).fill("text")];
    await vi.advanceTimersByTimeAsync(50);
    expect(writes()).toEqual([paste(image)]);
    await vi.advanceTimersByTimeAsync(100);
    expect(writes()).toEqual([paste(image), "\r"]);
    await expect(result).resolves.toMatchObject({ confirmed: true, attempts: 1 });
  });

  it("requires two distinct new markers and a stable screen before Enter", async () => {
    const body = paste(image + "\n\\\\host\\photos\\one.WEBP");
    let rows = ["[Image #3]"];
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => rows);
    const result = send(body);
    await start();
    rows = ["[Image #3] [Image #4] [Image #4]"];
    await vi.advanceTimersByTimeAsync(800);
    expect(writes()).toEqual([body]);
    rows = ["[Image #4] [Image #5]"];
    await vi.advanceTimersByTimeAsync(50);
    rows = ["[Image #4] [Image #5] done"];
    await vi.advanceTimersByTimeAsync(50);
    expect(writes()).toEqual([body]);
    await vi.advanceTimersByTimeAsync(50);
    expect(writes()).toEqual([body, "\r"]);
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ confirmed: false, reason: "submit_unconfirmed" });
  });

  it("stops waiting for a still screen once the images are in", async () => {
    let frame = 0, pasted = false;
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => [`output ${frame++}`, pasted ? "[Image #4]" : "Pasting…"]);
    const result = send();
    await start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(writes()).toEqual([paste(image)]);
    pasted = true;
    await vi.advanceTimersByTimeAsync(2100);
    expect(writes()).toEqual([paste(image), "\r"]);
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ confirmed: false, reason: "submit_unconfirmed" });
  });

  it("does not wait for a number when the path comes back as text", async () => {
    let rows = ["prompt"];
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => rows);
    const result = send(paste("save it here\nC:\\Album\\new photo.png"));
    await start();
    rows = ["Pasting…"];
    await vi.advanceTimersByTimeAsync(400);
    expect(writes()).toHaveLength(1);
    rows = ["save it here", "C:\\Album\\new", "photo.png"];
    await vi.advanceTimersByTimeAsync(150);
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toBe("\r");
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ reason: "submit_unconfirmed" });
  });

  it("retries an unreadable baseline before typing and excludes earlier markers", async () => {
    let rows = ["[Image #3]"];
    terminalBufferMocks.getTerminalBufferLines.mockImplementationOnce(() => { throw new Error("busy"); })
      .mockImplementation(() => rows);
    const result = send();
    await start();
    await vi.advanceTimersByTimeAsync(500);
    const reads = terminalBufferMocks.getTerminalBufferLines.mock.invocationCallOrder;
    expect(reads.length).toBeGreaterThanOrEqual(2);
    expect(reads[1]).toBeLessThan(ipcMocks.writeToSession.mock.invocationCallOrder[0]);
    rows = ["[Image #3]", "Pasting…"];
    await vi.advanceTimersByTimeAsync(400);
    expect(writes()).toEqual([paste(image)]);
    rows = ["[Image #3] [Image #4]"];
    await vi.advanceTimersByTimeAsync(150);
    expect(writes()).toEqual([paste(image), "\r"]);
    await flushSendTimers();
    await result;
  });

  it.each([false, true])("times out once with no new image, peer = %s", async peer => {
    const limit = peer ? 2400 : 15000;
    let submitted = 0;
    ipcMocks.writeToSession.mockImplementation(async (_id, text) => { if (text === "\r") submitted = Date.now(); });
    terminalBufferMocks.getTerminalBufferLines.mockReturnValueOnce(["[Image #3]"]).mockReturnValue(["Pasting…", "[Image #3]"]);
    const now = Date.now();
    const result = send(paste(image), peer ? now + limit + 4000 : undefined);
    await start();
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(writes()).toEqual([paste(image)]);
    await vi.advanceTimersByTimeAsync(1600);
    expect(submitted - now).toBe(limit);
    expect(writes()).toEqual([paste(image), "\r"]);
    await expect(result).resolves.toMatchObject({ confirmed: false, enterWritten: true, attempts: 1,
      reason: "image_load_unconfirmed", message: "画像の読み込みを確認できないまま Enter を送りました。端末の入力欄に文が残っていないか確認してください。自動では再送しません" });
  });

  it("drops the timeout notice when the record confirms the message", async () => {
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["Pasting…"]);
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const result = send();
    await start();
    await vi.advanceTimersByTimeAsync(15_100);
    expect(writes()).toEqual([paste(image), "\r"]);
    const outcome = await result;
    expect(outcome).toMatchObject({ confirmed: true, attempts: 1 });
    expect(outcome).not.toHaveProperty("reason");
    expect(outcome).not.toHaveProperty("message");
  });

  it("does not trust an old marker when every baseline read fails", async () => {
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => {
      if (!writes().length) throw new Error("busy");
      return ["[Image #3]"];
    });
    const result = send();
    await start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(writes()).toEqual([paste(image)]);
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ confirmed: false, attempts: 1 });
    expect(writes()).toEqual([paste(image), "\r"]);
  });

  it.each(["grok", "shell", "no image", "no paste", "relative path"] as const)(
    "keeps the ordinary two-sample delay for %s", async kind => {
      target(kind === "no image" || kind === "no paste" || kind === "relative path" ? "claude" : kind);
      const body = kind === "no image" ? paste("one\ntwo") : kind === "no paste" ? image
        : kind === "relative path" ? paste("one\nphoto.jpg") : paste(image);
      terminalBufferMocks.getTerminalBufferLines.mockReturnValueOnce(["prompt"]).mockReturnValue(["echo"]);
      const result = send(body);
      await start();
      await vi.advanceTimersByTimeAsync(99);
      expect(writes()).toEqual([body]);
      await vi.advanceTimersByTimeAsync(1);
      expect(writes()).toEqual([body, "\r"]);
      expect(terminalBufferMocks.getTerminalBufferLines.mock.calls.every(([, count]) => count === 24)).toBe(true);
      await flushSendTimers();
      await result;
    });

  it.each(["closed", "target_changed", "input_revision"])("retains the submit guard during loading: %s", async reason => {
    let rows = ["prompt"];
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => rows);
    const result = send();
    await start();
    rows = ["Pasting…"];
    await vi.advanceTimersByTimeAsync(1000);
    if (reason === "closed") useWorkspaceListStore.setState({ workspaces: [] });
    else messageMocks.writePaneMessage.mockResolvedValue({ sent: false, reason });
    rows = ["[Image #1]"];
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ sent: false, textWritten: true, enterWritten: false,
      reason: reason === "closed" ? "target_changed" : reason });
    expect(writes()).toEqual([paste(image)]);
    if (reason !== "closed") expect(messageMocks.writePaneMessage).toHaveBeenLastCalledWith(
      messageMocks.writePaneMessage.mock.calls[0][0], "\r", true);
  });
});

describe.each(["claude", "claude-codex"] as const)("%s ordinary messages", kind => {
  const rule = "────────────";
  const box = (input: string) => [rule, "❯ " + input, rule, "Haiku", "session", "-- INSERT --"];
  const text = "別の文";
  const send = (external: boolean) => handleSocketCommand("pane.send_text", {
    sessionId, text: external ? text : buildComposerPayload({ text, target: "claude" }).body, enter: true,
  }, undefined, external ? Date.now() + 25_000 : undefined);

  beforeEach(() => {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = kind;
    mountRunningWorkspace(ws);
    terminalBufferMocks.getTerminalBufferLines.mockReset();
    forgetSessionDraft(sessionId);
    messageMocks.preparePaneMessage.mockImplementation(async (id: string, agentMessage: boolean) => ({ guard: {
      sessionId: id, sessionEpoch: 5, sessionRevision: 11, attentionId: null, agentKind: kind,
      inputRevision: 7, lastEnterRevision: 5, agentMessage }, reason: null }));
  });
  afterEach(() => forgetSessionDraft(sessionId));

  it.each([true, false])("preserves both drafts before the first write (external=%s)", async external => {
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(box("書きかけの文です"));
    const result = send(external);
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ sent: false, reason: "terminal_draft", restoreDraft: true,
      message: expect.stringContaining("端末に書きかけの文があります。"), textWritten: false, enterWritten: false });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it("protects wrapped text before a separate body write", async () => {
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue([rule, "❯ 書きかけ", "の続き", rule]);
    await expect(handleSocketCommand("pane.send_text", { sessionId, text }, undefined, Date.now() + 25_000))
      .resolves.toMatchObject({ reason: "terminal_draft", textWritten: false });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["fresh example", [rule, '❯\u00a0Try "fix typecheck errors"', rule], { inputRevision: 0 }],
    ["example after a redraw", box('Try "edit a file"'), { inputRevision: 7, lastEnterRevision: 5 }],
    ["last Enter", box("前の文"), { inputRevision: 7, lastEnterRevision: 7 }],
    ["erased text", box("次の候補"), { inputRevision: 9, lastEnterRevision: 5, clearedInputRevision: 9 }],
    ["history", ["❯ 前の文", "● はい", ...box("")], { inputRevision: 7, lastEnterRevision: 5 }],
    ["incomplete frame", [rule, "❯ 途中の表示"], { inputRevision: 7, lastEnterRevision: 5 }],
  ] as const)("does not block on %s", async (name, rows, revision) => {
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { sessionId, sessionEpoch: 5, agentKind: kind,
      agentMessage: true, ...revision } });
    terminalBufferMocks.getTerminalBufferLines.mockReturnValueOnce(rows).mockReturnValue(box(text));
    if (name === "incomplete frame") {
      terminalBufferMocks.getTerminalBufferLines.mockReset().mockReturnValueOnce(rows).mockReturnValueOnce(box("")).mockReturnValue(box(text));
    }
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const result = send(false);
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ confirmed: true });
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual(["\x1b[200~別の文\x1b[201~", "\r"]);
  });

  it.each([
    ["an unread screen", undefined, true],
    ["half of the editor", ["● 1023", rule, "❯ 書きか"], true],
    ["the editor gone", ["● 1023", "● 1024"], true],
    ["an unread screen before an empty editor", undefined, false],
  ] as const)("looks for the typed line again after %s", async (_, first, typed) => {
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { sessionId, sessionEpoch: 5, agentKind: kind,
      agentMessage: true, inputRevision: 9, lastEnterRevision: 7 } });
    let reads = 0;
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => {
      if (messageMocks.writePaneMessage.mock.calls.length) return box(text);
      if (++reads > 3) return box(typed ? "書きかけの文です" : "");
      if (!first) throw new Error("busy");
      return first;
    });
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const result = send(false);
    await flushSendTimers();
    if (typed) await expect(result).resolves.toMatchObject({ reason: "terminal_draft", textWritten: false, enterWritten: false });
    else await expect(result).resolves.toMatchObject({ confirmed: true });
    expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(typed ? 0 : 2);
  });

  it.each([true, false])("goes by what was typed when the editor never shows (typed=%s)", async typed => {
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { sessionId, sessionEpoch: 5, agentKind: kind,
      agentMessage: true, inputRevision: 9, lastEnterRevision: 7 } });
    observeSessionInput(sessionId, typed ? "書きかけの文です" : "\x1b[D");
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() =>
      messageMocks.writePaneMessage.mock.calls.length ? box(text) : ["● 1023", "● 1024"]);
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const result = send(false);
    await flushSendTimers();
    if (typed) await expect(result).resolves.toMatchObject({ reason: "terminal_draft", textWritten: false, enterWritten: false });
    else await expect(result).resolves.toMatchObject({ confirmed: true });
    expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(typed ? 0 : 2);
  });

  it("protects an example that was actually typed", async () => {
    const example = 'Try "explain the code"';
    observeSessionInput(sessionId, example);
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(box(example));
    const result = send(true);
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ reason: "terminal_draft" });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
  });

  it.each([true, false])("does not select the current rewind entry (external=%s)", async external => {
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue([
      "Rewind", "Restore the code and/or conversation to the point before…", "No code changes",
      "❯ (current)", "↑/↓ to navigate · enter to continue · esc to cancel",
    ]);
    const result = send(external);
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ sent: false, reason: "prompt_unavailable",
      restoreDraft: true, textWritten: false, enterWritten: false });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it.each(["approval", "input"] as const)("directs a pending %s to a place that can answer it", async ask => {
    useSessionAttentionStore.setState({ seatBySession: { [sessionId]: sampleSeat("needs_answer", {
      ask: { kind: ask, since: 1, count: 1, blocking: true },
    }) } });
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: null, reason: "pending_prompt" });
    const result = await send(false);
    expect(result).toMatchObject({ sent: false, reason: "pending_prompt", textWritten: false, enterWritten: false,
      message: ask === "approval" ? "タブを開いて、端末で許可するかどうかを選んでください。" : expect.stringContaining("質問カード") });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
  });
});

describe.each(["claude", "claude-codex"] as const)("a %s notice in place of the editor", kind => {
  it("keeps the message, and still lets Enter alone close the notice", async () => {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = kind;
    mountRunningWorkspace(ws);
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(
      ["──────────", "We're changing auto mode.", "", "enter to continue ·", "esc to cancel", ""]);
    const refused = handleSocketCommand("pane.send_text", { sessionId, text: "続けて", enter: true });
    await flushSendTimers();
    await expect(refused).resolves.toMatchObject({
      sent: false, reason: "prompt_unavailable", textWritten: false, enterWritten: false, restoreDraft: true });
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    void handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter" });
    await flushSendTimers();
    expect(ipcMocks.writeToSession.mock.calls.map(([, data]) => data)).toEqual(["\r"]);
  });
});

// A question or a permission is on the screen up to a second before the session says that it waits.
describe.each(["claude", "claude-codex"] as const)("a list of choices %s has just put on the screen", kind => {
  const editor = ["─".repeat(20), "❯ ", "─".repeat(20), "  ? for shortcuts"];
  const dialogs = [["a question", rowsOf("written")], ["the review of several", rowsOf("four", 4)],
    ["ticked choices with Submit under the cursor", rowsOf("several", 6)], ["a permission", rowsOf("permission")],
    // All that is read of a tall one.
    ["a long answer that hides the choices", rowsOf("writtenLong", 2).filter(row => row.trim()).slice(-24)],
    ["an answer in the vim editor mode", rowsOf("vimWritten", 2)], ["the same in a narrow terminal", rowsOf("vimWritten30", 2)],
    ["one beside ticked choices", rowsOf("vimSeveralWritten", 6)],
    ["a long one that hides the choices", rowsOf("vimWrittenLong", 2).filter(row => row.trim()).slice(-24)]] as const;
  const send = (args: Record<string, unknown> = {}) => handleSocketCommand("pane.send_text", { sessionId, text: "次の依頼", enter: true, ...args });
  const written = () => ipcMocks.writeToSession.mock.calls.map(([, data]) => data);
  beforeEach(() => {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = kind;
    mountRunningWorkspace(ws);
  });

  it.each(dialogs)("takes no message (%s)", async (_, rows) => {
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(rows);
    const refused = send();
    await flushSendTimers();
    await expect(refused).resolves.toMatchObject({ sent: false, reason: "pending_prompt", textWritten: false, enterWritten: false });
    expect(written()).toEqual([]);
  });

  it.each(dialogs)("takes no Enter when it comes after the text (%s)", async (_, rows) => {
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => written().length ? rows : editor);
    const refused = send();
    await flushSendTimers();
    await expect(refused).resolves.toMatchObject({ sent: false, reason: "pending_prompt", textWritten: true, enterWritten: false });
    expect(written()).toHaveLength(1);
    expect(written()).not.toContain("\r");
  });

  it.each(dialogs)("takes no Enter that was sent by itself (%s)", async (_, rows) => {
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => written().length ? rows : editor);
    const text = send({ enter: false });
    await flushSendTimers();
    await text;
    expect(written()).toHaveLength(1);
    const refused = send({ text: "", enter: false, key: "enter" });
    await flushSendTimers();
    await expect(refused).resolves.toMatchObject({ sent: false, reason: "pending_prompt", enterWritten: false });
    expect(written()).toHaveLength(1);
  });

  it("takes an Enter that has no text of ours before it, as the menus of the program itself need it", async () => {
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(rowsOf("permission"));
    void send({ text: "", enter: false, key: "enter" });
    await flushSendTimers();
    expect(written()).toEqual(["\r"]);
  });

  it("names the menu of a limit, and leaves it alone", async () => {
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["─".repeat(20), "What do you want to do? You've hit your weekly limit",
      "❯ 1. Stop and wait for the limit to reset", "  2. Switch to extra usage", "enter to confirm · esc to cancel"]);
    const refused = send();
    await flushSendTimers();
    await expect(refused).resolves.toMatchObject({ sent: false, reason: "limit_menu", textWritten: false, enterWritten: false });
    expect(written()).toEqual([]);
  });

  it.each([
    ["in what a reply says", ["❯ 1. Yes", "  2. No", "enter to select · esc to cancel", ...editor]],
    ["over the hints of the input box", ["❯ 1. Yes", "  2. No", ...editor.slice(0, 3), "  enter to search · esc to cancel"]],
  ])("is not seen %s", async (_, rows) => {
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(rows);
    void send();
    await flushSendTimers();
    expect(written()[0]).toContain("次の依頼");
  });
});

describe.each(["codex", "claude", "claude-codex", "grok"] as const)("observed startup of %s", kind => {
  const args = { sessionId, text: "起動を確認", enter: true };
  const writes = () => messageMocks.writePaneMessage.mock.calls.map(call => call[1]);
  const guard = { sessionId, sessionEpoch: 5, sessionRevision: 11, inputRevision: 0, attentionId: null,
    agentKind: null, agentMessage: true, agentSessionId: null, agentPid: null, agentStartedAt: null };
  const observe = (liveAgentKind: string | null) => usePaneMetadataStore.setState({
    volatileMetadata: { [sessionId]: { liveAgentKind, ptyAlive: true } },
  });
  beforeEach(() => {
    const ws = workspace();
    ws.panes[0].tabs[0].launchEnv = { MYCMUX_LAUNCH_TARGET: kind };
    useWorkspaceListStore.setState({ workspaces: [ws] });
    messageMocks.preparePaneMessage.mockResolvedValue({ guard });
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() =>
      ["────", "› " + (writes().length ? args.text : "Ask Codex"), "────"]);
  });

  it.each(["local", "peer", "external"])("never writes into a shell left by a failed launch (%s)", async route => {
    observe(null);
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["PS D:\\work>"]);
    const start = Date.now();
    const budget = route === "local" ? 70_000 : route === "peer" ? 20_000 : 25_000;
    const end = start + budget;
    const result = handleSocketCommand("pane.send_text", args, route === "peer" ? {
      context: { command: "pane.send_text", receivedAt: start, deadline: end }, expiresAt: end,
    } : undefined, route === "external" ? end : undefined);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(budget);
    await expect(result).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false,
      restoreDraft: true, message: expect.stringContaining("起動") });
    observe(kind);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(writes()).toEqual([]);
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it.each(["automatic reply", "keystroke"])("checks startup input after a terminal query (%s)", async cause => {
    observe(null);
    const pending = { ...guard, foreground: null, inputRevision: 7, lastEnterRevision: 7 };
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: pending });
    const result = handleSocketCommand("pane.send_text", args);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(200);
    // Replies can change the screen, but only a user's key advances the input fence.
    const fresh = { ...pending, foreground: [kind, 41], foregroundStartedAt: 4000,
      sessionRevision: 15, inputRevision: cause === "keystroke" ? 8 : 7 };
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: fresh });
    observe(kind);
    await vi.advanceTimersByTimeAsync(3_000);
    if (cause === "keystroke") {
      await expect(result).resolves.toMatchObject({ sent: false, reason: "input_revision", restoreDraft: true });
      expect(writes()).toEqual([]);
    } else {
      await expect(result).resolves.toMatchObject({ confirmed: true });
      expect(writes()).toEqual([args.text, "\r"]);
      expect(messageMocks.writePaneMessage.mock.calls[0][0]).toEqual(fresh);
    }
  });

  if (kind !== "codex") it.each(["body", "Enter"])("keeps %s out of a startup trust menu", async step => {
    observe(null);
    const menu = ["Do you trust this folder?", "❯ 1. Yes", "  2. No", "Enter to confirm"];
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() =>
      step === "body" || writes().length ? menu : ["ready"]);
    const result = handleSocketCommand("pane.send_text", args);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(250);
    observe(kind);
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ sent: false, reason: "pending_prompt", enterWritten: false,
      textWritten: step === "Enter", ...(step === "body" ? { restoreDraft: true } : {}) });
    expect(writes()).toEqual(step === "body" ? [] : [args.text]);
  });

  if (kind === "claude" || kind === "claude-codex") it.each([["several40", 0], ["writtenLong", 2]] as const)(
    "takes no Enter in a tall dialog that follows the start (%s)", async (scene, step) => {
      observe(null);
      const rows = rowsOf(scene, step).filter(row => row.trim());
      terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => writes().length ? rows : ["ready"]);
      const result = handleSocketCommand("pane.send_text", args);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(250);
      observe(kind);
      await flushSendTimers();
      await expect(result).resolves.toMatchObject({ sent: false, reason: "pending_prompt", textWritten: true, enterWritten: false });
      expect(writes()).toEqual([args.text]);
    });

  if (kind === "claude" || kind === "claude-codex") {
    const prompt = [`$ ${kind}`, "─".repeat(20), " Trust this folder?", " D:\\work", " Files here can run code without asking.",
      " ❯ No, exit", "   Yes, I trust this folder", " enter to confirm · esc to cancel"];
    const declined = [...prompt, "Claude Code didn't start because this folder isn't trusted.",
      "Run claude again and choose Yes, or run it in another folder."];
    const shell = ["sample@PC MINGW64 /d/work", "$"];

    it.each([["a message", args], ["Enter alone", { sessionId, text: "", key: "enter" }]])(
      "leaves the shell alone after the folder was declined, before the monitor has noticed (%s)", async (_, sent) => {
        observe(kind);
        messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...guard, foreground: null } });
        terminalBufferMocks.getTerminalBufferLines.mockReturnValue([...declined, ...shell]);
        const result = handleSocketCommand("pane.send_text", sent);
        await flushSendTimers();
        await expect(result).resolves.toMatchObject({
          sent: false, reason: kind + "_startup_timeout", textWritten: false, enterWritten: false, restoreDraft: true });
        expect(writes()).toEqual([]);
        expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
      });

    it("writes nothing while Claude Code ends because of the folder", async () => {
      observe(kind);
      messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...guard, foreground: [kind, 41], foregroundStartedAt: 4000 } });
      terminalBufferMocks.getTerminalBufferLines.mockReturnValue(declined);
      const result = handleSocketCommand("pane.send_text", args);
      await flushSendTimers();
      await expect(result).resolves.toMatchObject({
        sent: false, reason: kind + "_startup_timeout", textWritten: false, enterWritten: false, restoreDraft: true });
      expect(writes()).toEqual([]);
    });

    it.each(["starts", "asks"])("goes by the next Claude Code below the one that ended (it %s)", async (next) => {
      observe(kind);
      messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: { ...guard, foreground: null } })
        .mockResolvedValue({ guard: { ...guard, foreground: [kind, 42], foregroundStartedAt: 5000 } });
      terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => [...declined, shell[0],
        ...next === "asks" ? prompt : [prompt[0], "Claude Code v2.1.358", ...writes().length ? [args.text] : []]]);
      const result = handleSocketCommand("pane.send_text", args);
      await flushSendTimers();
      if (next === "asks") {
        await expect(result).resolves.toMatchObject({ sent: false, reason: "pending_prompt", textWritten: false });
        expect(writes()).toEqual([]);
      } else {
        await expect(result).resolves.toMatchObject({ confirmed: true });
        expect(writes()).toEqual([args.text, "\r"]);
      }
    });
  }

  it.each([null, kind])("waits no longer than a moment for another CLI after one has ended (%s)", async (next) => {
    const store = usePaneMetadataStore.getState();
    store.setLiveAgent(sessionId, kind, true, { startedAt: 4000 });
    store.setLiveAgent(sessionId, null, true);
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...guard, foreground: null } });
    const done = vi.fn();
    void waitForPaneAgent(sessionId, kind, { checkEditor: false }).then(done);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(done).not.toHaveBeenCalled();
    store.setLiveAgent(sessionId, next, true, { startedAt: 5000 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(done).toHaveBeenCalledWith(next && expect.objectContaining({ waited: true }));
  });

  it("refuses the shell after an observed launch ends without a conversation", async () => {
    const store = usePaneMetadataStore.getState();
    store.setLiveAgent(sessionId, kind, true, { startedAt: 4000 });
    store.setLiveAgent(sessionId, null, true);
    for (const text of [args.text, ""]) {
      await expect(handleSocketCommand("pane.send_text", { ...args, text })).resolves.toMatchObject({
        sent: false, reason: kind + "_startup_timeout", textWritten: false, enterWritten: false,
        restoreDraft: true, message: expect.stringContaining("ランチャー"),
      });
    }
    expect(writes()).toEqual([]);
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  describe("a CLI that has just started", () => {
    const rule = "─".repeat(20);
    const editor = () => {
      const typed = writes().length ? args.text : "";
      return kind === "codex" ? [rule, "› " + (typed || "Ask Codex"), rule]
        : kind === "grok" ? ["┌" + rule + "┐", "│ > " + typed + " │", "└" + rule + "┘", "Enter:send │ Ctrl+x:shortcuts"]
        : [rule, "❯ " + typed, rule, "  ? for shortcuts"];
    };
    // As they come up in a folder that is not trusted yet. Grok takes the letter "y" for a yes.
    const question = kind === "codex" ? ["Update available", "› 1. Update now", "  2. Skip", "", "  enter continue · esc skip"]
      : kind === "grok" ? ["Do you trust the contents of this directory?", "D:\\work\\算数", "Grok Build may run or modify contents in this directory,",
        "posing security risks.", "Yes, proceed                 y", "No, quit                     n", "Grok Build  1.0.116 [stable]"]
      : ["Trust this folder?", "D:\\work\\算数", "Files here can run code without asking.", "❯ No, exit", "  Yes, I trust this folder",
        "enter to confirm · esc to cancel"];
    let next: Record<string, unknown>;
    let rows: () => string[];
    beforeEach(() => {
      next = { ...guard, foreground: [kind, 42], foregroundStartedAt: Date.now() };
      rows = () => [`$ ${kind}`];
      terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => rows());
      messageMocks.preparePaneMessage.mockImplementation(async () => ({ guard: next }));
    });
    const place = (how: string) => {
      const store = usePaneMetadataStore.getState();
      if (how === "after another one ended") {
        store.setLiveAgent(sessionId, kind, true, { startedAt: 4000 });
        store.setLiveAgent(sessionId, null, true);
      } else observe(how === "already listed" ? kind : null);
    };
    const heldFor = async (time: number, by?: number) => {
      const result = handleSocketCommand("pane.send_text", args, undefined, by);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(time);
      expect(writes()).toEqual([]);
      return { result };
    };

    it.each(["after another one ended", "already listed", "not listed yet"].flatMap(how => [[how, "editor"], [how, "question"]]))(
      "takes a message only once it shows something (%s, its %s)", async (how, shown) => {
        place(how);
        const { result } = await heldFor(5_000);
        rows = shown === "editor" ? editor : () => question;
        await vi.advanceTimersByTimeAsync(5_000);
        if (shown === "editor") {
          await expect(result).resolves.toMatchObject({ confirmed: true });
          expect(writes()).toEqual([args.text, "\r"]);
        } else {
          await expect(result).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false,
            restoreDraft: true, reason: kind === "codex" ? "limit_menu" : "pending_prompt" });
          expect(writes()).toEqual([]);
        }
      });

    if (kind !== "codex") it("takes a message without what it shows when that is still unknown after the time to start", async () => {
      place("already listed");
      next = { ...next, foregroundStartedAt: Date.now() - 64_000 };
      rows = () => ["Loading", ...writes()];
      const { result } = await heldFor(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(result).resolves.toMatchObject({ confirmed: true });
      expect(writes()).toEqual([args.text, "\r"]);
    });

    it("refuses a message as soon as it is known to ask", async () => {
      place("after another one ended");
      const { result } = await heldFor(3_000);
      messageMocks.preparePaneMessage.mockResolvedValue({ guard: null, reason: "pending_prompt" });
      if (kind === "codex") rows = () => question;
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(result).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false,
        reason: kind === "codex" ? "limit_menu" : "pending_prompt" });
      expect(writes()).toEqual([]);
    });

    it.each(kind === "codex" ? [0] : [0, 3_000])("writes nothing when it ends without showing anything (after %d ms)", async after => {
      place("after another one ended");
      const known = Date.now() + after;
      messageMocks.preparePaneMessage.mockReset().mockResolvedValueOnce({ guard: next })
        .mockImplementation(async () => ({ guard: Date.now() < known ? next : { ...guard, foreground: null } }));
      const { result } = await heldFor(14_000);
      await expect(result).resolves.toMatchObject({
        sent: false, reason: kind + "_startup_timeout", textWritten: false, enterWritten: false, restoreDraft: true });
      expect(writes()).toEqual([]);
    });

    it.each(["after another one ended", "already listed"])("gives up in time for the caller when it shows nothing (%s)", async how => {
      place(how);
      const { result } = await heldFor(25_000, Date.now() + 25_000);
      await expect(result).resolves.toMatchObject({ sent: false, reason: kind + "_startup_timeout", textWritten: false, enterWritten: false });
      expect(writes()).toEqual([]);
    });

    it.each([["a message", args.text, "pending_prompt"], ["Enter alone", "", kind + "_startup_timeout"]])(
      "refuses %s while it is known to ask", async (_, text, reason) => {
        place("after another one ended");
        messageMocks.preparePaneMessage.mockResolvedValue({ guard: null, reason: "pending_prompt" });
        const result = handleSocketCommand("pane.send_text", { ...args, text });
        await flushSendTimers();
        await expect(result).resolves.toMatchObject({ sent: false, reason, textWritten: false, enterWritten: false });
        expect(writes()).toEqual([]);
      });
  });

  it.each(["local", "peer", "external"])("does not treat an ID from the launcher as a conversation (%s)", async route => {
    const store = usePaneMetadataStore.getState();
    store.setLiveAgent(sessionId, kind, true, { startedAt: 4000, agentSessionId: "requested" });
    store.setLiveAgent(sessionId, null, true);
    store.setVolatileMetadata(sessionId, { processTitle: "pwsh.exe" });
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["PS D:\\work>"]);
    const receivedAt = Date.now();
    const expiresAt = receivedAt + (route === "peer" ? 20_000 : 25_000);
    for (const text of [args.text, ""]) {
      const pending = handleSocketCommand("pane.send_text", { ...args, text }, route === "peer" ? {
        context: { command: "pane.send_text", receivedAt, deadline: expiresAt }, expiresAt,
      } : undefined, route === "external" ? expiresAt : undefined);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(pending).resolves.toMatchObject({
        sent: false, reason: kind + "_startup_timeout", textWritten: false, enterWritten: false, restoreDraft: true,
      });
    }
    expect(writes()).toEqual([]);
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
  });

  it.each(["fresh", "resumed"])("allows shell sends after /exit in a %s CLI until a failed relaunch", async mode => {
    const { noteTurnInput } = await import("../../src/components/terminal/terminalTurnMarkers");
    const store = usePaneMetadataStore.getState();
    const launch = mode === "fresh" ? { startedAt: 4000 }
      : { startedAt: 4000, agentSessionId: "resumed", turnStartedAt: 1500 };
    store.setLiveAgent(sessionId, kind, true, launch);
    for (const key of "/exit\r") noteTurnInput(sessionId, key);
    store.setLiveAgent(sessionId, kind, true, launch);
    store.setLiveAgent(sessionId, null, true);
    store.setVolatileMetadata(sessionId, { processTitle: "pwsh.exe" });
    const text = "git status";
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() =>
      [writes().includes("\r") ? "done" : "PS> " + (writes().length ? text : "")]);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([text, "\r"]);

    store.setLiveAgent(sessionId, kind, true, { ...launch, startedAt: 5000 });
    store.setLiveAgent(sessionId, null, true);
    await expect(handleSocketCommand("pane.send_text", args)).resolves.toMatchObject({
      sent: false, reason: kind + "_startup_timeout", textWritten: false, enterWritten: false,
    });
    expect(writes()).toEqual([text, "\r"]);
  });

  it("does not borrow a previous conversation after a second launch fails", async () => {
    const store = usePaneMetadataStore.getState();
    store.setLiveAgent(sessionId, kind, true, { agentSessionId: "used", startedAt: 1000, turnStartedAt: 1500 });
    store.setLiveAgent(sessionId, kind, true, { agentSessionId: "used", startedAt: 2000, turnStartedAt: 1500 });
    store.setLiveAgent(sessionId, null, true);
    await expect(handleSocketCommand("pane.send_text", args)).resolves.toMatchObject({ sent: false, restoreDraft: true });
    expect(writes()).toEqual([]);
  });

  it.each(["body", "Enter"])("does not trust an old monitor sample before %s", async step => {
    observe(kind);
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
      ...guard, requireForeground: true, foreground: [kind, 41], foregroundStartedAt: 4000,
    } });
    messageMocks.writePaneMessage.mockImplementation(async (receipt, data, submit) => {
      expect(receipt).toMatchObject({ requireForeground: true, foreground: [kind, 41], foregroundStartedAt: 4000 });
      if (submit || step === "body") return { sent: false, reason: "agent_not_running" };
      await ipcMocks.writeToSession(sessionId, data);
      return { sent: true };
    });
    const result = handleSocketCommand("pane.send_text", args);
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ sent: false, textWritten: step === "Enter", enterWritten: false });
    expect(ipcMocks.writeToSession.mock.calls).toEqual(step === "body" ? [] : [[sessionId, args.text]]);
    expect(messageMocks.preparePaneMessage).toHaveBeenCalledWith(sessionId, true, false, true);
  });

  it("waits for process evidence even with a prompt, without requiring a conversation ID", async () => {
    const result = handleSocketCommand("pane.send_text", args);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(32_000);
    expect(writes()).toEqual([]);
    observe(kind);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(result).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([args.text, "\r"]);
  });

  it.each(["lost", "observed"])("refreshes an initially missing native process before the first write (%s)", async mode => {
    observe(kind);
    const waiting = { ...guard, foreground: null };
    const ready = { ...guard, foreground: [kind, 34] };
    messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: waiting })
      .mockResolvedValue({ guard: mode === "lost" ? waiting : ready });
    const result = handleSocketCommand("pane.send_text", args);
    await flushSendTimers();
    if (mode === "lost") {
      await expect(result).resolves.toMatchObject({ sent: false, restoreDraft: true });
      expect(writes()).toEqual([]);
    } else {
      await expect(result).resolves.toMatchObject({ confirmed: true });
      expect(writes()).toEqual([args.text, "\r"]);
      expect(messageMocks.writePaneMessage.mock.calls[0][0]).toEqual(ready);
    }
  });

  it.each([{ text: "text only" }, { text: "", key: "enter" }, { text: "text with key", key: "esc" }])(
    "does not pass through a failed launch on a split or raw write (%#)", async part => {
      const result = handleSocketCommand("pane.send_text", { sessionId, ...part }, undefined, Date.now() + 25_000);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(25_000);
      await expect(result).resolves.toMatchObject({ sent: false, restoreDraft: true, enterWritten: false });
      expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
      expect(writes()).toEqual([]);
    },
  );

  it("checks again when the process disappears between body and Enter", async () => {
    observe(kind);
    messageMocks.writePaneMessage.mockImplementationOnce(async () => {
      observe(null);
      return { sent: true };
    });
    const result = handleSocketCommand("pane.send_text", args);
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ sent: false, textWritten: true, enterWritten: false });
    expect(writes()).toEqual([args.text]);
  });
});

describe("Codex launcher readiness", () => {
  const short = "タブを開いた直後の確認";
  const long = Array.from({ length: 20 }, (_, i) => ("第" + i + "行　" + "青い空を見上げる。".repeat(10))
    .slice(0, i === 19 ? 75 : 74)).join("\x1b[13;2u");
  const prompt = ["────", "› Ask Codex to do anything", "────"];
  let rows: string[];
  const guard = { sessionId, sessionEpoch: 5, sessionRevision: 11, inputRevision: 0, attentionId: null,
    agentKind: null, agentMessage: true, agentSessionId: null, agentPid: null, agentStartedAt: null };
  const liveCodex = { ...guard, agentKind: "codex", agentSessionId: "thread", inputRevision: 7, lastEnterRevision: 7 };
  const writes = () => messageMocks.writePaneMessage.mock.calls.map(call => call[1]);
  beforeEach(async () => {
    const ws = workspace();
    Object.assign(ws.panes[0].tabs[0], { agentKind: "codex", launchEnv: { MYCMUX_LAUNCH_TARGET: "codex" } });
    mountRunningWorkspace(ws);
    rows = [];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    messageMocks.preparePaneMessage.mockReset().mockResolvedValue({ guard });
    messageMocks.writePaneMessage.mockReset().mockImplementation(async (_g, data, submit) => {
      rows = submit ? prompt : ["────", "› " + data.split("\x1b[13;2u").join(""), "────"];
      return { sent: true };
    });
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    await import("../../src/stores/toastStore");
  });
  afterEach(() => { terminalSizeCache.delete(sessionId); });
  afterEach(flushSendTimers);

  it.each([[500, short], [1000, long], [4000, long]] as const)(
    "counts %i ms from tab creation, including the launcher and loading screen", async (click, text) => {
      const { useToastStore } = await import("../../src/stores/toastStore");
      const waiting = () => useToastStore.getState().toasts.map(toast => toast.message);
      if (click === 1000) messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...guard, inputRevision: 2 } });
      if (click === 4000) messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...guard,
        agentKind: "codex", agentSessionId: "bound", agentPid: 123, agentStartedAt: 1 } });
      await vi.advanceTimersByTimeAsync(click);
      const result = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(300);
      expect.soft(writes()).toEqual([]);
      expect.soft(waiting()).toContain("Codex の起動を待っています。");
      rows = [">_ OpenAI Codex", "loading", ...prompt];
      await vi.advanceTimersByTimeAsync(600);
      expect.soft(writes()).toEqual([]);
      rows = [">_ OpenAI Codex", ...prompt, "gpt-5.4 default · D:\\project"];
      await vi.advanceTimersByTimeAsync(300);
      expect.soft(writes()).toEqual([text]);
      expect.soft(waiting()).not.toContain("Codex の起動を待っています。");
      await flushSendTimers();
      await expect(result).resolves.toMatchObject({ confirmed: true });
      expect(writes()).toEqual([text, "\r"]);
    },
  );

  it.each([
    ["local edit", null, 7, 7, undefined, true],
    ["edit after Enter", null, 8, 7, undefined, true],
    ["edit after clearing", "thread", 8, 6, 7, true],
    ["separate body", "thread", 8, 7, undefined, true],
    ["fresh editor", null, 0, undefined, undefined, false],
    ["after Enter", null, 7, 7, undefined, false],
    ["after clearing", "thread", 7, 6, 7, false],
  ] as const)("checks a clipped Codex suggestion before writing from the composer (%s)",
    async (mode, agentSessionId, inputRevision, lastEnterRevision, clearedInputRevision, blocked) => {
      const rule = "─".repeat(18);
      rows = [rule, "› Ask a follow-up", rule];
      messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
        ...guard, agentKind: "codex", agentSessionId, inputRevision, lastEnterRevision, clearedInputRevision,
      } });
      if (mode === "local edit") observeSessionInput(sessionId, "Ask a follow-up");
      try {
        const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: mode !== "separate body" });
        await vi.dynamicImportSettled();
        await flushSendTimers();
        if (blocked) {
          await expect(pending).resolves.toMatchObject({
            sent: false, reason: "terminal_draft", textWritten: false, enterWritten: false, restoreDraft: true,
          });
          expect(writes()).toEqual([]);
        } else {
          await expect(pending).resolves.toMatchObject({ confirmed: true });
          expect(writes()).toEqual([short, "\r"]);
        }
      } finally {
        forgetSessionDraft(sessionId);
      }
    });

  it.each(["composer", "external", "opening", "pending"])("leaves the draft untouched in the Codex review menu (%s)", async route => {
    const menu = ["Select a review preset", "", "› 1. Review against a base branch  (PR Style)",
      "  2. Review uncommitted changes", "  3. Review a commit", "  4. Custom review instructions",
      "", "  enter select · esc back", ""];
    rows = route === "opening" ? ["Loading"] : menu;
    messageMocks.preparePaneMessage.mockResolvedValue(route === "pending" ? { guard: null, reason: "pending_prompt" }
      : { guard: { ...guard, agentKind: "codex", agentSessionId: "thread", inputRevision: 7 } });
    const done = vi.fn();
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true },
      undefined, route === "composer" ? undefined : Date.now() + 25_000);
    void pending.then(done);
    await vi.dynamicImportSettled();
    rows = menu;
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({
      sent: false, reason: "limit_menu", textWritten: false, enterWritten: false, restoreDraft: true,
      message: "タブを開いてメニューを閉じてください。",
    }));
    expect(writes()).toEqual([]);
  });

  it.each(["composer", "external", "opening"])("keeps a message out of the Codex update menu (%s)", async route => {
    // A digit or Enter chooses here, and the first choice installs a new version.
    const menu = ["Update available · 0.177.4 → 0.180.0", "", "Release notes: https://github.com/openai/codex/releases/latest", "",
      "› 1. Update now (runs `npm install -g @openai/codex`)", "  2. Skip", "  3. Skip until next version",
      "", "  enter continue · esc skip", ""];
    rows = route === "opening" ? ["Loading"] : menu;
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...guard, agentKind: "codex", inputRevision: 0 } });
    const done = vi.fn();
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "1. 表を直す", enter: true },
      undefined, route === "composer" ? undefined : Date.now() + 25_000);
    void pending.then(done);
    await vi.dynamicImportSettled();
    rows = menu;
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({
      sent: false, reason: "limit_menu", textWritten: false, enterWritten: false, restoreDraft: true,
      message: "タブを開いてメニューを閉じてください。",
    }));
    expect(writes()).toEqual([]);
  });

  // Screens from Codex 0.180.0.
  it.each([
    // 28 columns: the keys take two rows.
    ["  Update available · 0.177.4", "  → 0.180.0", "↑", "› 1. Update now (runs `npm", "", "  enter continue · esc", "  skip"],
    ["Hooks need review", "› 1. Review hooks", "  2. Trust all and continue", "", "  enter confirm · esc skip"],
    ["  Daemon", "", "›    Restart background server", "", "  enter select · esc back"],
    ["  Skills", "", "› [x] Repo Scout        Summarize the repo layout", "", "  space/enter toggle · esc close"],
    ["  Introducing a new model", "", "› 1. Try new model", "  2. Use existing model", "", "  enter/esc confirm · ⌃c quit"],
  ])("keeps a message out of any other Codex menu (%s)", async (...menu) => {
    rows = menu;
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...guard, agentKind: "codex", agentSessionId: "thread", inputRevision: 7 } });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ sent: false, reason: "limit_menu", textWritten: false, enterWritten: false });
    expect(writes()).toEqual([]);
  });

  it.each([
    ["after a reply", "OK", ["! echo", "", "  gpt-5.4 high fast · ~/work · Context 0% used", "     Shell mode"]],
    ["empty shell", "!echo OK", ["!", "", "  gpt-5.4 high fast · ~/work · Context 0% used", "     Shell mode"]],
    ["startup", "OK", ["!", "", "  gpt-5.4 high fast · ~/work · Context 0% used", "     Shell mode"]],
    ["during a reply", "OK", ["• Working (3s • esc to interrupt)", "! echo", "  tab to queue message · esc to interrupt   Shell mode"]],
    ["hints in two rows", "OK", ["! echo", "  for agents · ? for shortcuts   Shell mode · vim: insert", "  esc to interrupt     Context 2% used"]],
    ["a wrapped command between rules", "OK", ["• reply", "─".repeat(40), "! echo first", "  second", "─".repeat(40), "  Shell mode"]],
    ["a command taller than what is read", "OK", [...Array.from({ length: 23 }, (_, i) => `  line ${i}`), "  Shell mode"]],
  ])("leaves an active Codex shell untouched (%s)", async (mode, text, screen) => {
    rows = screen;
    if (mode !== "startup") messageMocks.preparePaneMessage.mockResolvedValue({ guard: liveCodex });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({
      reason: "terminal_draft", textWritten: false, enterWritten: false, restoreDraft: true,
    });
    expect(writes()).toEqual([]);
  });

  it.each([
    ["! old command", "Shell mode", "› Ask Codex to do anything", "98% context left"],
    ["! old command", "• A reply mentioning Shell mode"],
    ["! old command", "• A reply", "Shell mode"],
    ["! old command", "Shell mode", "› Ask Codex to do anything"],
    ["! old command", "› Use  Shell mode"],
  ])("ignores shell history above the current editor or reply (%#)", async (...screen) => {
    rows = screen;
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: liveCodex });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await flushSendTimers();
    expect(writes()).toEqual([short, "\r"]);
    await pending;
  });

  it.each(["tab", "down", "tab after a missed read"] as const)("checks the Codex draft before text paired with %s", async mode => {
    const key = mode === "down" ? "down" : "tab";
    rows = ["› 前半", "tab to queue message"];
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: liveCodex });
    if (mode === "tab after a missed read") messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: null });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "後半", key });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ reason: "terminal_draft", textWritten: false, enterWritten: false });
    expect(writes()).toEqual([]);
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it.each(["composer", "dashboard"] as const)("checks a wrapped, idle Codex line against the %s draft", async route => {
    rows = ["› 端末の前半", "  と後半", "98% context left"];
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: liveCodex });
    const draft = { text: "端末の前半と後半", clean: true, pending: "", inPaste: false };
    if (route === "dashboard") observeSessionInput(sessionId, draft.text);
    try {
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true },
        undefined, undefined, route === "composer" ? draft : undefined);
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ reason: "terminal_draft", textWritten: false, enterWritten: false });
      expect(writes()).toEqual([]);
    } finally {
      forgetSessionDraft(sessionId);
    }
  });

  describe("a line typed during a reply and not sent", () => {
    const rule = "─".repeat(24);
    const reply = ["• 1 から数える", "  1023", "  1024"];
    const editor = (text: string) => [...reply, rule, "› " + text, rule, "tab to queue message · esc to interrupt"];
    const typed = "端末の書きかけ";
    const send = (draft?: Parameters<typeof handleSocketCommand>[4]) =>
      handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true }, undefined, undefined, draft);
    const read = (next: () => string[]) => terminalBufferMocks.getTerminalBufferLines.mockImplementation(() =>
      messageMocks.writePaneMessage.mock.calls.length ? rows : next());
    beforeEach(() => {
      messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...liveCodex, inputRevision: 9 } });
    });
    afterEach(() => forgetSessionDraft(sessionId));

    it.each([
      ["an unread screen", undefined],
      ["the editor gone while a row of the reply is drawn", reply],
      ["the rule alone", [...reply, rule]],
      ["a marker without its text", [...reply, rule, "›"]],
      ["the editor without the rule below it", [...reply, rule, "› 端末の書"]],
      ["the previous message alone", ["› 1 から数えて", ...reply]],
    ] as const)("is found again after %s", async (_, first) => {
      let reads = 0;
      read(() => {
        if (++reads > 4) return editor(typed);
        if (!first) throw new Error("busy");
        return [...first];
      });
      const pending = send();
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ reason: "terminal_draft", textWritten: false, enterWritten: false, restoreDraft: true });
      expect(writes()).toEqual([]);
    });

    it.each([undefined, [...reply, rule, "›"]])("does not hold up a message once the editor is seen empty (%#)", async first => {
      let reads = 0;
      read(() => {
        if (++reads > 4) return editor("Ask a follow-up question");
        if (!first) throw new Error("busy");
        return first;
      });
      const pending = send();
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(400);
      expect(writes()[0]).toBe(short);
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ confirmed: true });
    });

    it.each(["composer", "dashboard", "arrow only", "after Enter"] as const)("decides by what was typed when the editor never shows (%s)", async mode => {
      read(() => reply);
      if (mode === "dashboard") observeSessionInput(sessionId, typed);
      if (mode === "arrow only") observeSessionInput(sessionId, "\x1b[D");
      if (mode === "after Enter") {
        // The line in the record went out with an Enter that this window did not write.
        observeSessionInput(sessionId, typed);
        messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...liveCodex, inputRevision: 9, lastEnterRevision: 9 } });
      }
      const pending = send(mode === "composer" ? { text: typed, clean: false, pending: "", inPaste: false } : undefined);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(writes()).toHaveLength(mode === "after Enter" ? 2 : 0);
      await flushSendTimers();
      const refused = mode === "composer" || mode === "dashboard";
      await expect(pending).resolves.toMatchObject(refused ? { reason: "terminal_draft", textWritten: false } : { confirmed: true });
      expect(writes()).toEqual(refused ? [] : [short, "\r"]);
    });
  });

  it.each([
    [26, "Ask Codex to do anythin", 7, false],
    [19, "Ask Codex to do", 7, false],
    [40, "Ask Codex to do anythin", 7, true],
    [26, "Ask Codex to do anythin", 8, true],
  ] as const)("checks the edge and edits on a borderless %i-column prompt (%#)", async (cols, hint, inputRevision, blocked) => {
    terminalSizeCache.set(sessionId, { cols, rows: 12 });
    rows = ["› " + hint, "100% context left"];
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...liveCodex, inputRevision } });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await flushSendTimers();
    if (blocked) await expect(pending).resolves.toMatchObject({ reason: "terminal_draft" });
    else await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual(blocked ? [] : [short, "\r"]);
  });

  it("keeps a wrapped draft longer than the clipped suggestion", async () => {
    terminalSizeCache.set(sessionId, { cols: 22, rows: 12 });
    rows = ["› Ask Codex to do any", "  thin", "tab to queue"];
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...liveCodex, inputRevision: 8 } });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ reason: "terminal_draft" });
    expect(writes()).toEqual([]);
  });

  it.each(["» Ask Codex to do anything", "› Ask Codex to do anythin"])(
    "accepts an image in an empty Codex editor showing %s", async line => {
      terminalSizeCache.set(sessionId, { cols: 26, rows: 12 });
      rows = [line, "100% context left"];
      messageMocks.preparePaneMessage.mockResolvedValue({ guard: liveCodex });
      messageMocks.writePaneMessage.mockImplementation(async () => {
        rows = [line[0] + " [Image #1]", "100% context left"];
        return { sent: true };
      });
      const image = "/tmp/chart.png";
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: image, enter: true });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ confirmed: true });
      expect(writes()).toEqual([image, "\r"]);
    });

  it("keeps a session shortcut out of a model menu with three rows of keys", async () => {
    terminalSizeCache.set(sessionId, { cols: 18, rows: 30 });
    rows = ["› 2. Medium", "", "  enter default ·", "  s session · esc", "  back"];
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: liveCodex });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "start", enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ reason: "limit_menu", textWritten: false, enterWritten: false });
    expect(writes()).toEqual([]);
  });

  it.each([
    [40, "enter default ·", "s session · esc", "back"],
    [18, "enter · esc back", "last two lines", "of a reply"],
    [18, "» enter default ·", "s session · esc", "back"],
    [18, "│ enter default ·", "s session · esc", "back"],
    [18, "enter · esc · type to continue", "more", "esc back"],
  ] as const)("does not join unrelated rows into a three-line menu (%#)", async (cols, ...screen) => {
    terminalSizeCache.set(sessionId, { cols, rows: 30 });
    rows = screen;
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: liveCodex });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await flushSendTimers();
    expect(writes()).toEqual([short, "\r"]);
    await pending;
  });

  it("keeps text sent with a key out of a Codex menu too", async () => {
    rows = ["Update available · 0.177.4 → 0.180.0", "", "› 1. Update now (runs `npm install -g @openai/codex`)",
      "  2. Skip", "  3. Skip until next version", "", "  enter continue · esc skip"];
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "1. 表を直す", key: "tab" });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ sent: false, reason: "limit_menu", textWritten: false });
    expect(writes()).toEqual([]);
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  describe("a question that Codex does not wait for", () => {
    // Text typed into the opened question becomes its answer, and a digit picks a choice.
    const opened = ["• 表を直しています", "", "どちらの表を直しますか？", "", "› 1. 上の表", "  2. 下の表", "  Type your answer", "",
      "  enter submit   ⌃] skip   ⇧→ main prompt   ⇧← next question"];
    beforeEach(() => { messageMocks.preparePaneMessage.mockResolvedValue({ guard: liveCodex }); });

    it.each([
      ["composer", { text: short, enter: true }],
      ["external", { text: short, enter: true }],
      ["body alone", { text: short }],
      ["with a key", { text: "2 番", key: "tab" }],
      ["image", { text: "/tmp/chart.png", enter: true }],
    ] as const)("takes no message while it is open (%s)", async (route, request) => {
      rows = opened;
      const pending = handleSocketCommand("pane.send_text", { sessionId, ...request }, undefined,
        route === "external" ? Date.now() + 25_000 : undefined);
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ sent: false, reason: "question_open", textWritten: false, enterWritten: false,
        restoreDraft: true, message: expect.stringContaining("質問の画面が開いています") });
      expect(writes()).toEqual([]);
      expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    });

    it("takes a message while it is folded", async () => {
      rows = ["• 表を直しています", "  ? 2 questions · 15s", "    ⇧← to answer", ...prompt, "  ? for shortcuts"];
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ confirmed: true });
      expect(writes()).toEqual([short, "\r"]);
    });

    it.each(["› 1. 上の表", "› Type your answer"])("takes no Enter when it is opened after the text was written (%s)", async marked => {
      rows = prompt;
      messageMocks.writePaneMessage.mockImplementation(async () => {
        rows = [...opened.slice(0, 4), marked, ...opened.slice(-2)];
        return { sent: true };
      });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(pending).resolves.toMatchObject({ sent: false, textWritten: true, enterWritten: false });
      expect(writes()).toEqual([short]);
    });
  });

  it.each([
    ["idle, like a choice", ["• はい", "", "› 1. Yes", "", "  gpt-6.3-astra low · ~/work"]],
    ["answering", ["• Working (3s • esc to interrupt)", "", "› 表の 2 行目を見て", "", "  gpt-6.3-astra low · ~/work", "  tab to queue message"]],
    ["answering, Ultra", ["» 前半", "tab to queue message"]],
    ["answering, wrapped", ["• Working (3s • esc to interrupt)", "", "› 表の 2 行目を見て、合計が", "  合わない所を書いて", "", "  tab to queue"]],
    ["answering, like a choice", ["• Working (3s • esc to interrupt)", "", "› 1. Yes", "", "  tab to queue message"]],
    ["answering, ruled", ["• Working (3s • esc to interrupt)", "────", "› 1. Yes", "────", "  tab to queue message"]],
  ])("does not mix a message into a draft typed in Codex (%s)", async (_mode, screen) => {
    rows = screen;
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...guard, agentKind: "codex", agentSessionId: "thread", inputRevision: 7 } });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({
      sent: false, reason: "terminal_draft", textWritten: false, enterWritten: false, restoreDraft: true,
    });
    expect(writes()).toEqual([]);
  });

  it("reads a folder named after two keys as part of the Codex status line, not as a menu", async () => {
    rows = ["• はい", "", "› Ask Codex to do anything", "", "  gpt-6.3-astra low · ~/enter-esc"];
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...guard, agentKind: "codex", agentSessionId: "thread", inputRevision: 7 } });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([short, "\r"]);
  });

  it("still sends to Codex under a banner that lets typing continue", async () => {
    // Enter reaches this choice only while the editor is empty.
    const screen = (text: string) => ["  Your 2026 Codex Recap", "", "› Watch now", "  Don’t ask again for 2026", "",
      "  ↑↓ choose · enter select · esc dismiss · type to continue", "", "────", `› ${text}`, "────",
      "  Context 0% used · GPT-6.3 Astra low · ~\\work", "  · Ready", "  ⚠ 4 warnings · f2 to view"];
    rows = screen("Ask Codex to do anything");
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...guard, agentKind: "codex", agentSessionId: "thread", inputRevision: 7 } });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    void pending.then(() => {});
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(50);
    expect(writes()[0]).toBe(short);
    rows = screen(short);
    await flushSendTimers();
    expect(writes()).toEqual([short, "\r"]);
    await pending;
  });

  it("reports the missing editor after seeing an unbound Codex prompt on this process", async () => {
    rows = prompt;
    const process = { ...guard, foreground: ["codex", 21], foregroundStartedAt: 42000 };
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: process });
    const first = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await flushSendTimers();
    await expect(first).resolves.toMatchObject({ confirmed: true });
    rows = [];
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...process, inputRevision: 2 } });
    const next = handleSocketCommand("pane.send_text", { sessionId, text: "next", enter: true }, undefined, Date.now() + 25_000);
    await flushSendTimers();
    await expect(next).resolves.toMatchObject({
      reason: "prompt_unavailable", textWritten: false, enterWritten: false, restoreDraft: true,
      message: expect.stringContaining("文は書き込んでいません"),
    });
    expect(writes()).toEqual([short, "\r"]);
  });

  it.each([0, 2])("sends one external message to an empty Codex editor at revision %i", async revision => {
    const suggestion = revision ? "Ask a follow-up question" : "Ask Codex to do anything";
    rows = ["────────", "› " + suggestion, "────────", "? for shortcuts"];
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
      ...guard, agentKind: "codex", agentSessionId: "thread", inputRevision: revision,
      lastEnterRevision: revision || undefined,
    } });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true }, undefined, Date.now() + 25_000);
    await vi.dynamicImportSettled();
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([short, "\r"]);
  });

  it.each(["peer", "external"])("finds a live Codex before the next monitor pass (%s)", async route => {
    usePaneMetadataStore.setState({ volatileMetadata: { [sessionId]: { liveAgentKind: null, ptyAlive: route === "peer" } } });
    rows = prompt;
    const receivedAt = Date.now();
    const expiresAt = receivedAt + (route === "peer" ? 20_000 : 25_000);
    const detected = { ...guard, foreground: ["codex", 42], foregroundStartedAt: 1000, requireForeground: true };
    messageMocks.preparePaneMessage.mockImplementation(async () => ({
      guard: Date.now() < receivedAt + 800 ? { ...guard, foreground: null } : detected,
    }));
    const result = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true }, route === "peer"
      ? { context: { command: "pane.send_text", receivedAt, deadline: expiresAt }, expiresAt } : undefined,
      route === "peer" ? undefined : expiresAt);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(750);
    expect(writes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(writes()).toEqual([short, "\r"]);
    await expect(result).resolves.toMatchObject({ confirmed: true });
    expect(messageMocks.writePaneMessage.mock.calls[0][0]).toEqual(detected);
    expect(usePaneMetadataStore.getState().volatileMetadata[sessionId]?.liveAgentKind).toBeNull();
  });

  it("keeps the process found by the startup probe pinned while waiting for the editor", async () => {
    usePaneMetadataStore.setState({ volatileMetadata: {} });
    const process = { ...guard, foreground: ["codex", 42], foregroundStartedAt: 1000, requireForeground: true };
    messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: { ...guard, foreground: null } })
      .mockResolvedValueOnce({ guard: process })
      .mockResolvedValue({ guard: { ...process, foregroundStartedAt: 2000 } });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(900);
    expect(writes()).toEqual([]);
    rows = prompt;
    await vi.advanceTimersByTimeAsync(300);
    await expect(pending).resolves.toMatchObject({ sent: false, reason: "target_changed", restoreDraft: true });
    expect(writes()).toEqual([]);
  });

  it("waits for the slowest loaded editor to appear even after the previous cutoff", async () => {
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(62_000);
    rows = [">_ OpenAI Codex (v0.177.4)", ...prompt, "? for shortcuts"];
    await vi.advanceTimersByTimeAsync(100);
    expect.soft(writes()).toEqual([short]);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([short, "\r"]);
  });

  const startupLimit = 68_762;
  it("waits through a slow launch that outlasts 15 seconds", async () => {
    const result = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(startupLimit - 200);
    expect(writes()).toEqual([]);
    rows = prompt;
    await vi.advanceTimersByTimeAsync(150);
    expect(writes()).toEqual([short]);
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([short, "\r"]);
  });

  it.each([
    "D:\\project\\loading", "gpt-5.4 default · D:\\project\\loading",
    "• Investigate loading and Waiting for startup", "title · loading", "› loading",
  ])("allows the first draft when loading is ordinary text: %s", async line => {
    rows = [">_ OpenAI Codex (v0.177.4)", line, ...prompt, "← for agents · ? for shortcuts"];
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(150);
    expect.soft(writes()).toEqual([short]);
    rows = writes().length ? rows : prompt;
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
  });

  it.each(["loading", "  ⠋ Loading… (12s)", "… loading · 1.2s", "Waiting for startup  · esc cancel"])(
    "continues waiting on the Codex loading line: %s", async line => {
      rows = [">_ OpenAI Codex (v0.177.4)", line, ...prompt, "? for shortcuts"];
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(700);
      expect(writes()).toEqual([]);
      rows = prompt;
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ confirmed: true });
    },
  );

  it("does not write through Waiting for startup below the visible editor", async () => {
    rows = [...prompt, "Waiting for startup  · esc cancel"];
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect.soft(writes()).toEqual([]);
    rows = prompt;
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([short, "\r"]);
  });

  it.each(["stable", "changed", "choice", "loading", "blank", "pending"] as const)(
    "only falls back to a quiet, readable editor at the startup limit (%s)", async mode => {
      rows = ["OpenAI Codex", "│ Type a message"];
      if (mode === "choice") rows.push("1. Allow", "2. Decline");
      if (mode === "loading") rows.push("Loading…");
      if (mode === "blank") rows = [];
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(startupLimit - 3_000);
      if (mode === "changed") rows = ["OpenAI Codex", "│ New prompt"];
      if (mode === "pending") messageMocks.writePaneMessage.mockResolvedValue({ sent: false, reason: "pending_prompt" });
      await vi.advanceTimersByTimeAsync(2_999);
      expect(writes()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      if (mode === "stable") {
        expect(writes()).toEqual([short]);
        await flushSendTimers();
        await expect(pending).resolves.toMatchObject({ confirmed: true });
        expect(writes()).toEqual([short, "\r"]);
      } else {
        await expect(pending).resolves.toMatchObject({ sent: false, textWritten: false,
          reason: mode === "pending" ? "pending_prompt" : "codex_startup_timeout" });
        expect(writes()).toEqual(mode === "pending" ? [short] : []);
      }
    },
  );

  it.each(["socket", "peer", "ready too late", "slow echo", "timely", "slow write"])(
    "keeps a socket or peer send inside its response deadline (%s)", async mode => {
      const start = Date.now();
      const peer = mode === "peer";
      const budget = peer ? 20_000 : 25_000;
      const expiresAt = start + budget;
      if (mode === "slow echo" || mode === "timely" || mode === "slow write") rows = prompt;
      if (mode === "slow echo") messageMocks.writePaneMessage.mockImplementation(async () => {
        rows = ["────", "› " + short[0], "────"];
        return { sent: true };
      });
      if (mode === "slow write") messageMocks.writePaneMessage.mockImplementation(async () => {
        await new Promise(resolve => setTimeout(resolve, 35_000));
        return { sent: true };
      });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true }, peer ? {
        context: { command: "pane.send_text", receivedAt: start, deadline: start + 25_000 }, expiresAt,
      } : undefined, peer ? undefined : expiresAt);
      const done = vi.fn();
      void pending.then(done, done);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(budget - 2_000);
      if (mode === "ready too late") rows = prompt;
      await vi.advanceTimersByTimeAsync(1_999);
      expect.soft(done).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(7_000);
      rows = prompt;
      await vi.advanceTimersByTimeAsync(70_000);
      if (mode === "timely") {
        expect(writes()).toEqual([short, "\r"]);
        expect(done).toHaveBeenCalledWith(expect.objectContaining({ confirmed: true }));
      } else if (mode === "slow echo" || mode === "slow write") {
        expect(writes()).toEqual([short]);
        expect(done).toHaveBeenCalledWith(expect.objectContaining(mode === "slow echo"
          ? { sent: false, textWritten: true, enterWritten: false, reason: "send_deadline" }
          : { confirmed: false, writeMayHaveOccurred: true }));
      } else {
        expect(writes()).toEqual([]);
        expect(done).toHaveBeenCalledWith(expect.objectContaining({ sent: false, textWritten: false,
          enterWritten: false, reason: "codex_startup_timeout",
          message: "Codex の起動を確認できなかったため、文は書き込んでいません。" }));
      }
    },
  );

  it.each(["external", "peer", "moving", "bound moving", "loading", "choice", "history", "late change"])(
    "requires a quiet borderless Codex editor within the transport deadline (%s)", async mode => {
      const receivedAt = Date.now();
      const peer = mode === "peer";
      const expiresAt = receivedAt + (peer ? 20_000 : 25_000);
      rows = [">_ OpenAI Codex", "› Ask Codex to do anything", "? for shortcuts"];
      if (peer || mode === "external") messageMocks.writePaneMessage.mockImplementation(async (_guard, data, submit) => {
        rows = ["› " + (submit ? "Ask a follow-up question" : data), "? for shortcuts"];
        return { sent: true };
      });
      if (mode === "loading") rows.push("Waiting for startup");
      if (mode === "choice") rows.push("› 1. Allow", "  2. No");
      if (mode === "history") rows.push("• old reply");
      if (mode === "bound moving") messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
        ...guard, inputRevision: 7, agentKind: "codex", agentSessionId: "thread",
      } });
      if (mode.endsWith("moving")) terminalBufferMocks.getTerminalBufferLines.mockImplementation(() =>
        ["frame " + Date.now(), "› Ask Codex to do anything"]);
      if (mode === "late change") messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard }).mockImplementation(async () => {
        rows = ["› 1. Allow", "  2. No"];
        return { guard };
      });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true }, peer ? {
        context: { command: "pane.send_text", receivedAt, deadline: expiresAt }, expiresAt,
      } : undefined, peer ? undefined : expiresAt);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(2_999);
      expect(writes()).toEqual([]);
      await vi.advanceTimersByTimeAsync(expiresAt - Date.now() - 1);
      if (mode === "external" || peer) {
        await expect(pending).resolves.toMatchObject({ confirmed: true });
        expect(writes()).toEqual([short, "\r"]);
      } else {
        await expect(pending).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false,
          message: expect.stringContaining("文は書き込んでいません") });
        expect(writes()).toEqual([]);
      }
    },
  );

  it.each([
    ["external", "first", 0], ["peer", "first", 0],
    ["external", "bound", 7_499], ["peer", "bound", 5_833],
    ["external", "restored", 7_499],
    ["external", "unrecognized", 0], ["peer", "unrecognized", 0],
  ] as const)("sends to a quiet unframed Codex from %s (%s)", async (route, mode, length) => {
    const receivedAt = Date.now();
    const peer = route === "peer";
    const expiresAt = receivedAt + (peer ? 20_000 : 25_000);
    const text = length ? "文".repeat(length) : short;
    const editor = ["\u203a Ask a follow-up question", "? for shortcuts    100% context left"];
    rows = mode === "unrecognized" ? ["OpenAI Codex", "│ Type a message"] : editor;
    if (mode !== "first") messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
      ...guard, agentKind: "codex", agentSessionId: "thread",
      ...(mode === "restored" ? { source: { readOffset: 10 } } : { inputRevision: 7 }),
    } });
    messageMocks.writePaneMessage.mockImplementation(async (_guard, data, submit) => {
      rows = submit ? editor : ["› " + data, editor[1]];
      return { sent: true };
    });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true }, peer ? {
      context: { command: "pane.send_text", receivedAt, deadline: expiresAt }, expiresAt,
    } : undefined, peer ? undefined : expiresAt);
    await vi.dynamicImportSettled();
    if (mode === "first") {
      await vi.advanceTimersByTimeAsync(2_999);
      expect(writes()).toEqual([]);
    }
    await vi.advanceTimersByTimeAsync(expiresAt - Date.now() - 1);
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([text, "\r"]);
  });

  it.each([
    ["external", "first"], ["peer", "first"], ["external", "bound"], ["peer", "bound"],
  ] as const)("ignores numbered Codex messages and replies above the borderless editor (%s, %s)", async (route, mode) => {
    const peer = route === "peer";
    const receivedAt = Date.now();
    const expiresAt = receivedAt + (peer ? 20_000 : 25_000);
    const screen = cliScreens.codex_done.filter(line => !/^─{3,}$/.test(line.trim()));
    const input = screen.lastIndexOf("› Ask Codex to do anything");
    expect(input).toBeGreaterThan(0);
    const history = [...screen.slice(0, input), "1. 変更しました。", "2. 確認しました。"];
    const footer = [...screen.slice(input + 1), ""];
    rows = [...history, screen[input], ...footer];
    if (mode === "bound") messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
      ...guard, agentKind: "codex", agentSessionId: "thread", inputRevision: 7,
    } });
    messageMocks.writePaneMessage.mockImplementation(async (_guard, data, submit) => {
      rows = [...history, submit ? screen[input] : "› " + data, ...footer];
      return { sent: true };
    });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true }, peer ? {
      context: { command: "pane.send_text", receivedAt, deadline: expiresAt }, expiresAt,
    } : undefined, peer ? undefined : expiresAt);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(expiresAt - Date.now() - 1);
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([short, "\r"]);
  });

  it.each(["old loading", "older block", "nearby loading", "selected", "menu instructions"])(
    "checks only the current Codex startup block (%s)", async mode => {
      messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
        ...guard, agentKind: "codex", agentSessionId: "thread", inputRevision: 7,
      } });
      const editor = ["› Ask a follow-up question", "? for shortcuts"];
      rows = ["loading", "ready", "line one", "line two", "line three", ...editor];
      if (mode === "older block") rows = ["1. earlier list", "2. done", "", "OpenAI Codex", "│ Type a message"];
      if (mode === "nearby loading") rows = ["1. earlier list", "loading", ...editor];
      if (mode === "selected") rows = ["1. Allow once", "› 2. Always allow", "? for shortcuts", ""];
      if (mode === "menu instructions") rows = ["› 1. Allow", "  2. No", "", "Press enter to confirm", ""];
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true }, undefined, Date.now() + 25_000);
      await vi.dynamicImportSettled();
      await flushSendTimers();
      if (mode === "old loading" || mode === "older block") {
        await expect(pending).resolves.toMatchObject({ confirmed: true });
        expect(writes()).toEqual([short, "\r"]);
      } else {
        await expect(pending).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false,
          message: expect.stringContaining("文は書き込んでいません") });
        expect(writes()).toEqual([]);
      }
    },
  );

  it.each(["loading", "choice", "blank", "late change", "draft", "restored draft"])(
    "keeps a known Codex conversation guarded on a %s screen", async mode => {
      const bound = { ...guard, inputRevision: 7, agentKind: "codex", agentSessionId: "thread" };
      messageMocks.preparePaneMessage.mockResolvedValue({ guard: bound });
      rows = ["OpenAI Codex", "│ Type a message"];
      if (mode === "loading") rows.push("Waiting for startup");
      if (mode === "choice") rows.push("› 1. Allow", "  2. No");
      if (mode === "blank") rows = [];
      if (mode.endsWith("draft")) rows = ["› work in progress", "? for shortcuts    100% context left"];
      if (mode === "restored draft") messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
        ...bound, inputRevision: 0, source: { readOffset: 10 },
      } });
      if (mode === "late change") messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: bound })
        .mockImplementation(async () => {
          rows = ["OpenAI Codex", "│ still drawing"];
          return { guard: bound };
        });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true }, undefined, Date.now() + 25_000);
      await vi.dynamicImportSettled();
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false,
        ...(mode.endsWith("draft") ? { reason: "input_revision" } : { message: expect.stringContaining("文は書き込んでいません") }) });
      expect(writes()).toEqual([]);
    },
  );

  it.each(Array.from({ length: 10 }, (_, index) => index * 100))(
    "does not write to a borderless Codex redrawing once per second at offset %i ms", async offset => {
      const start = Date.now();
      const fromSeat = offset % 200 === 0;
      useSessionAttentionStore.setState({ seatBySession: {
        [sessionId]: fromSeat ? sampleSeat("working", { turn_active: true }) : sampleSeat("unknown"),
      } });
      messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
        ...guard, agentKind: "codex", agentSessionId: "thread", inputRevision: 7,
      } });
      terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => {
        const seconds = 12 + Math.floor((Date.now() - start + offset) / 1000);
        return ["Working (" + seconds + "s" + (fromSeat ? "" : " · esc to interrupt") + ")",
          "› Ask a follow-up question", "? for shortcuts"];
      });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true }, undefined, start + 15_000);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await pending).toMatchObject({ sent: false, textWritten: false, enterWritten: false,
        message: expect.stringContaining("文は書き込んでいません") });
      expect(writes()).toEqual([]);
    },
  );

  it.each([
    ["external", false], ["external", true], ["peer", false], ["peer", true],
  ] as const)("waits for the whole borderless screen without a working indicator (%s, paste=%s)", async (route, paste) => {
    const peer = route === "peer";
    const receivedAt = Date.now();
    const expiresAt = receivedAt + (peer ? 20_000 : 25_000);
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
      ...guard, agentKind: "codex", agentSessionId: "thread", inputRevision: 7,
    } });
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() =>
      ["frame " + Math.floor((Date.now() - receivedAt) / 1000), "› Ask a follow-up question", "? for shortcuts"]);
    const text = paste ? "\x1b[200~" + short + "\x1b[201~" : short;
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true }, peer ? {
      context: { command: "pane.send_text", receivedAt, deadline: expiresAt }, expiresAt,
    } : undefined, peer ? undefined : expiresAt);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(expiresAt - receivedAt);
    await expect(pending).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false,
      message: expect.stringContaining("文は書き込んでいません") });
    expect(writes()).toEqual([]);
  });

  it("restarts the full quiet interval on a change before a bracketed Codex paste", async () => {
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
      ...guard, agentKind: "codex", agentSessionId: "thread", inputRevision: 7,
    } });
    rows = ["first frame", "› Ask a follow-up question", "? for shortcuts"];
    const text = "\x1b[200~" + short + "\x1b[201~";
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true }, undefined, Date.now() + 25_000);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(950);
    rows = ["last frame", "› Ask a follow-up question", "? for shortcuts"];
    await vi.advanceTimersByTimeAsync(3_049);
    expect(writes()).toEqual([]);
    await flushSendTimers();
    await pending;
    expect(writes()).toEqual([text, "\r"]);
  });

  it("does not use the startup fallback at a shorter peer deadline", async () => {
    rows = ["Codex", "Type a message"];
    const receivedAt = Date.now();
    const expiresAt = receivedAt + 4_000;
    const result = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true }, {
      context: { command: "pane.send_text", receivedAt, deadline: expiresAt }, expiresAt,
    });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(result).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false });
    expect(writes()).toEqual([]);
  });

  it.each(["history", "choice", "unreadable", "staged"])("keeps the draft out of a %s screen on timeout", async mode => {
    if (mode === "history") rows = ["› past question", "• answer", "────", "loading"];
    if (mode === "choice") rows = ["────", "› 1. Yes", "  2. No", "────", "Press enter to confirm"];
    if (mode === "unreadable") terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => { throw Error("starting"); });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: mode !== "staged" });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(startupLimit);
    await expect(pending).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false,
      reason: "codex_startup_timeout", message: "Codex の起動を確認できなかったため、文は書き込んでいません。" });
    expect(writes()).toEqual([]);
  });

  it.each(["automatic reply", "new identity", "draft", "late draft", "approval", "tab", "epoch", "pid", "process start", "conversation", "kind", "strict"])(
    "refreshes the startup input guard only for the same empty editor (%s)", async mode => {
      const typed = mode === "strict" || mode === "conversation" ? 0 : 3;
      const first = { ...guard, agentKind: "codex", agentPid: 20, agentStartedAt: 30,
        inputRevision: typed, lastEnterRevision: typed,
        ...(mode === "new identity" ? { agentKind: null, agentPid: null, agentStartedAt: null } : {}),
        ...(mode === "conversation" ? { agentSessionId: "old" } : {}) };
      const fresh = { ...first, agentKind: mode === "kind" ? "claude" : "codex",
        agentSessionId: "thread", agentPid: mode === "pid" ? 21 : 20, agentStartedAt: mode === "process start" ? 31 : 30,
        sessionEpoch: mode === "epoch" ? 6 : 5, inputRevision: first.inputRevision, sessionRevision: 15 };
      messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: first }).mockImplementationOnce(async () => {
        if (mode === "approval") return { guard: null, reason: "pending_prompt" };
        if (mode === "late draft") rows = ["────", "› my notes", "────"];
        if (mode === "tab") {
          const next = workspace();
          next.panes[0].tabs[0].id = "different";
          useWorkspaceListStore.setState({ workspaces: [next] });
        }
        return { guard: fresh };
      });
      const strict = mode === "strict";
      if (strict) useSessionAttentionStore.setState({ attentionBySession: { [sessionId]: {
        sessionId, attentionId: null, sessionEpoch: 5, sessionRevision: 11, kind: "none",
        detail: null, uiState: "waiting", stateSince: 1, occurrenceOrder: 1,
      } } });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true,
        ...(strict ? { expectedSessionEpoch: 5, expectedSessionRevision: 11, expectedAttentionId: null, expectedInputRevision: 0 } : {}) });
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(300);
      rows = mode === "draft" ? ["────", "› my notes", "────"] : prompt;
      await flushSendTimers();
      if (mode === "automatic reply" || mode === "new identity") {
        await expect(pending).resolves.toMatchObject({ confirmed: true });
        expect(messageMocks.writePaneMessage.mock.calls).toEqual([[fresh, short, false], [fresh, "\r", true]]);
      } else {
        await expect(pending).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false });
        expect(writes()).toEqual([]);
      }
    },
  );

  it("sends the first message whatever hint an untouched Codex editor shows", async () => {
    rows = ["────", "› Find and fix a bug in @filename", "────"];
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([short, "\r"]);
  });

  it("rejects a draft already in the first Codex editor", async () => {
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { ...guard, inputRevision: 3 } });
    rows = ["────", "› work in progress", "────"];
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false });
    expect(writes()).toEqual([]);
  });

  it.each(["pending_prompt", "input_revision", "session_epoch", "closed"])("keeps the original write fence after startup (%s)", async reason => {
    const result = handleSocketCommand("pane.send_text", { sessionId, text: short, enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(500);
    if (reason === "closed") useWorkspaceListStore.setState({ workspaces: [] });
    else messageMocks.writePaneMessage.mockResolvedValue({ sent: false, reason });
    rows = prompt;
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false,
      reason: reason === "closed" ? "target_changed" : reason });
    expect(messageMocks.writePaneMessage.mock.calls).toEqual(reason === "closed" ? [] : [[guard, short, false]]);
  });
});

describe("Codex delivery evidence", () => {
  const text = "短い確認";
  const args = { sessionId, text, enter: true };
  const retained = "文が Codex の入力欄に残っていて、まだ送られていません。端末を開き、文を確かめてから Enter を押してください。";
  const unknown = "送った文が届いたか確認できませんでした。端末の入力欄を見てください。";
  const empty = ["────", "› Ask Codex to do anything", "────"];
  const echo = ["────", "› " + text, "────"];
  let rows: string[];
  let typed: string[], after: string[];
  let input: number;
  let enteredAt: number;
  beforeEach(async () => {
    await Promise.all([
      import("../../src/stores/workspaceStore"), import("../../src/stores/recentInputStore"),
      import("../../src/components/terminal/terminalTurnMarkers"), import("../../src/components/terminal/terminalTurnModel"),
    ]);
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = "codex";
    mountRunningWorkspace(ws);
    rows = empty;
    typed = echo;
    after = [];
    input = 7;
    ipcMocks.getSessionInputRevision.mockImplementation(async () => input);
    enteredAt = -1;
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    messageMocks.preparePaneMessage.mockImplementation(async () => ({
      guard: { sessionId, sessionEpoch: 5, sessionRevision: 11, inputRevision: input, attentionId: null,
        agentKind: "codex", agentMessage: true, agentSessionId: "thread", agentPid: 12, agentStartedAt: 4,
        source: { readOffset: input } },
    }));
    messageMocks.writePaneMessage.mockImplementation(async (_guard, _data, submit) => {
      rows = submit ? after : typed;
      input++;
      if (submit) enteredAt = Date.now();
      return { sent: true };
    });
  });

  type Result = { checkDelivery?: () => Promise<string | null>; message?: string; confirmed: boolean };
  async function unconfirmed() {
    const result = handleSocketCommand("pane.send_text", args);
    await vi.dynamicImportSettled();
    let settled = false;
    void result.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1_600);
    if (!settled) {
      // An editor that disappears after the body now gets the paste budget.
      if (enteredAt < 0) await vi.advanceTimersByTimeAsync(8_000 - 1_600);
      await vi.advanceTimersByTimeAsync(enteredAt + 1_200 - Date.now());
    }
    const outcome = await result as Result;
    expect(outcome).toMatchObject({ ok: false, confirmed: false, reason: "submit_unconfirmed", enterWritten: true });
    expect(Date.now() - enteredAt).toBe(1_200);
    expect(JSON.parse(JSON.stringify(outcome))).toEqual({ sessionId, bytes: text.length + 1, ok: false,
      confirmed: false, attempts: 1, enterWritten: true, outcome: "unknown", reason: "submit_unconfirmed" });
    expect(outcome.checkDelivery).toBeTypeOf("function");
    return outcome.checkDelivery!;
  }

  it.each(["same", "same immediately", "other CLI", "other PID", "reused PID", "new epoch", "typed", "unreadable"])(
    "only follows a first Codex prompt on the original process (%s)", async mode => {
      const first = { sessionId, sessionEpoch: 5, sessionRevision: 11, inputRevision: 7, attentionId: null,
        agentKind: null, agentMessage: true, agentSessionId: null, agentPid: null, agentStartedAt: null,
        foreground: ["codex", 12], foregroundStartedAt: 4000, firstRecordAfter: Date.now() };
      messageMocks.preparePaneMessage.mockImplementation(async () => ({ guard: enteredAt < 0 ? first : {
        ...first, inputRevision: input + Number(mode === "typed"), agentKind: "codex", agentSessionId: "thread",
        sessionEpoch: mode === "new epoch" ? 6 : 5, agentPid: 12, agentStartedAt: 4,
        foreground: [mode === "other CLI" ? "grok" : "codex", mode === "other PID" ? 13 : 12],
        foregroundStartedAt: mode === "reused PID" ? 5000 : 4000,
      } }));
      after = mode === "same immediately" || mode === "other CLI" ? empty : [];
      if (mode === "same immediately") {
        const result = handleSocketCommand("pane.send_text", args);
        await vi.dynamicImportSettled();
        await vi.advanceTimersByTimeAsync(1_600);
        await expect(result).resolves.toMatchObject({ confirmed: true });
      } else {
        const check = await unconfirmed();
        if (mode !== "unreadable") rows = empty;
        const done = check();
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(done).resolves.toBe(mode === "same" ? null : unknown);
      }
      expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([text, "\r"]);
    },
  );

  it.each(["short", "blank", "staged", "multiline", "paste", "image"])("accepts a cleared prompt (%s)", async mode => {
    let body = text;
    if (mode === "multiline") {
      body = "短い\x1b[13;2u確認";
      typed = ["› 短い", "  確認", "────"];
    } else if (mode === "paste") {
      body = "x".repeat(1200);
      typed = ["› [Pasted Content 1200 chars]", "────"];
    } else if (mode === "image") {
      body = "D:\\photo.png";
      typed = ["› [Image #1]", "────"];
    }
    after = mode === "blank" ? ["›", "────"] : ["› " + body, "working", ...empty];
    if (mode === "staged") await handleSocketCommand("pane.send_text", { sessionId, text });
    const pending = handleSocketCommand("pane.send_text", { ...args, text: mode === "staged" ? "" : body });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ ok: true, confirmed: true, attempts: 1 });
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([body, "\r"]);
  });

  it.each(["newly complete", "view switch", "already switching", "redraw"])(
    "measures quiet time from a complete busy prompt (%s)", async mode => {
      if (mode === "already switching") rows = ["Working…"];
      const switching = mode === "view switch" || mode === "already switching";
      typed = switching ? [] : mode === "redraw" ? echo : ["Working", ...empty];
      after = empty;
      const pending = handleSocketCommand("pane.send_text", args);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(250);
      if (mode === "redraw") rows = ["Working", ...empty];
      await vi.advanceTimersByTimeAsync(switching ? 550 : 100);
      expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
      rows = echo;
      await vi.advanceTimersByTimeAsync(399);
      expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(151);
      expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([text, "\r"]);
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ confirmed: true });
    },
  );

  it("recognizes the complete numbered final line when its last 40 characters repeat", async () => {
    const lines = Array.from({ length: 20 }, (_, n) => "第" + (n + 1) + "行　" + "青い空を見上げる。".repeat(8));
    const body = lines.join("\x1b[13;2u");
    const viewport = (end: number) => [...lines.slice(end - 11, end).flatMap(line => [line.slice(0, 43), line.slice(43)]),
      "────", "esc to interrupt"];
    typed = viewport(19);
    after = empty;
    const pending = handleSocketCommand("pane.send_text", { ...args, text: body });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1_200);
    expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    rows = viewport(20);
    await vi.advanceTimersByTimeAsync(399);
    expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(251);
    expect.soft(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([body, "\r"]);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
  });

  it.each(["short", "long", "partial", "after refusal", "unreadable", "old menu"])(
    "checks the current numbered selection immediately before Enter (%s)", async mode => {
      const menu = ["Choose a model", "› 1. Current model", "  2. Another model", "Enter to confirm"];
      const body = mode === "long" ? text.repeat(250) : text;
      after = empty;
      typed = mode === "unreadable" ? [] : mode === "partial" ? ["› 短", "────"]
        : mode === "after refusal" ? echo : mode === "old menu" ? [...menu, ...echo] : menu;
      if (mode === "after refusal") {
        const write = messageMocks.writePaneMessage.getMockImplementation()!;
        messageMocks.writePaneMessage.mockImplementationOnce(write).mockImplementationOnce(async () => {
          rows = menu;
          return { sent: false, reason: "attention_id" };
        });
      }
      const pending = handleSocketCommand("pane.send_text", { ...args, text: body });
      await vi.dynamicImportSettled();
      if (mode === "partial") {
        await vi.advanceTimersByTimeAsync(9_000);
        rows = menu;
      }
      await vi.advanceTimersByTimeAsync(62_000);
      const writes = messageMocks.writePaneMessage.mock.calls.map(call => call[1]);
      if (mode === "unreadable" || mode === "old menu") {
        expect(writes).toEqual([text, "\r"]);
      } else {
        await expect(pending).resolves.toMatchObject({
          sent: false, reason: "pending_prompt", textWritten: true, enterWritten: false,
        });
        expect(writes).toEqual(mode === "after refusal" ? [body, "\r"] : [body]);
        if (mode === "short") {
          await expect(handleSocketCommand("pane.send_text", { sessionId, text: "second" }))
            .resolves.toMatchObject({ sent: false, reason: "send_in_progress", restoreDraft: true });
          expect(messageMocks.writePaneMessage).toHaveBeenCalledOnce();
        }
      }
    },
  );

  it.each(["short", "long"])("never submits a known prefix at the eight-second fallback (%s)", async mode => {
    const prefix = "試用版 03 の確認　";
    const body = prefix + "照合の文です。".repeat(mode === "long" ? 210 : 1);
    typed = ["› 試", "────"];
    after = empty;
    const pending = handleSocketCommand("pane.send_text", { ...args, text: body, enter: true });
    await vi.dynamicImportSettled();
    // The loaded ConPTY showed just three characters after 6.4 s, then
    // changed only its spaces. The next visible glyph arrived after 8.6 s.
    await vi.advanceTimersByTimeAsync(4_100);
    rows = ["› 試用版", "────"];
    await vi.advanceTimersByTimeAsync(4_500);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    rows = ["› " + prefix, "────"];
    await vi.advanceTimersByTimeAsync(10_000);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    rows = ["› " + body, "────"];
    await vi.advanceTimersByTimeAsync(399);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(201);
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([body, "\r"]);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
  });

  it("waits for the rest of a short echo when only its prefix has arrived", async () => {
    typed = ["› 短い", "────"];
    after = empty;
    const pending = handleSocketCommand("pane.send_text", args);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(500);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    rows = echo;
    await vi.advanceTimersByTimeAsync(300);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(2);
  });

  it.each(["prefix", "placeholder"])("does not submit during a slow partial echo (%s)", async mode => {
    typed = mode === "prefix" ? ["› 短い", "────"] : ["working", ...empty];
    after = empty;
    const pending = handleSocketCommand("pane.send_text", args);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(2_600);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    rows = echo;
    await vi.advanceTimersByTimeAsync(300);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(2);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
  });

  it.each([12, 24])("never appends another message to a retained %i-line Codex draft", async count => {
    rows = ["────────", "› first line", ...Array.from({ length: count - 1 }, (_, i) => "  line " + (i + 2)),
      "────────", "Context 5% used · Ready", "⚠ 4 warnings · f2 to view"];
    terminalBufferMocks.getTerminalBufferLines.mockImplementation((_id, limit) => rows.slice(-limit));
    const pending = handleSocketCommand("pane.send_text", args);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({
      sent: false, reason: "terminal_draft", textWritten: false, enterWritten: false, restoreDraft: true,
    });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
  });

  it.each([true, false])("protects a typed Codex draft after the first turn (rules=%s)", async ruled => {
    rows = [...(ruled ? ["────────", "› 書きかけ", "────────"] : ["› 書きかけ"]),
      "Context 5% used · Ready", "⚠ 4 warnings · f2 to view"];
    const pending = handleSocketCommand("pane.send_text", args);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({
      sent: false, reason: "terminal_draft", textWritten: false, enterWritten: false, restoreDraft: true,
    });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
  });

  it.each(["Ask Codex to do anything", "Ask a follow-up question", "redraw"])(
    "allows the next Codex message during a reply (%s)", async hint => {
      useSessionAttentionStore.setState({ seatBySession: { [sessionId]: sampleSeat("working", { turn_active: true }) } });
      rows = ["› previous question", "", "Working (12s · esc to interrupt)",
        ...(hint === "redraw" ? [] : ["────────", "› " + hint, "────────"])];
      messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
      const pending = handleSocketCommand("pane.send_text", args);
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ confirmed: true });
      expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([text, "\r"]);
    },
  );

  it("sees the Ultra echo below an old selection and submits it once", async () => {
    rows = ["› 1. Yes", "2. No", "» Ask a follow-up question", "98% context left"];
    typed = ["› 1. Yes", "2. No", "» " + text, "98% context left"];
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const pending = handleSocketCommand("pane.send_text", args);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([text, "\r"]);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
  });

  it("waits through the previous echo and the placeholder before the next burst", async () => {
    rows = ["› previous message", "────"];
    typed = empty;
    after = empty;
    const pending = handleSocketCommand("pane.send_text", args);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    rows = ["› 短", "────"];
    await vi.advanceTimersByTimeAsync(3_500);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    rows = echo;
    await vi.advanceTimersByTimeAsync(300);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(2);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
  });

  it.each(["joined emoji", "shell mode"])("does not spend the paste budget on a rendered short prompt (%s)", async mode => {
    // ConPTY may omit part of a joined emoji. In shell mode the final › is in history.
    const body = mode === "shell mode" ? "!echo test" : "笑顔😊と家族👩‍👩‍👧‍👦と旗🇯🇵を表示します。";
    typed = mode === "shell mode"
      ? ["› previous question", "• answer", "────", "! echo test", "────", "Shell mode"]
      : ["────", "› 笑顔😊 と家族👩‍👩‍と旗🇯🇵を表示します。", "────"];
    after = empty;
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const pending = handleSocketCommand("pane.send_text", { ...args, text: body });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(mode === "shell mode" ? 399 : 799);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(101);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(2);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([body, "\r"]);
  });

  it("waits for a changed, stable prompt of sufficient length before timing a partial render", async () => {
    const body = "1234567890";
    typed = ["› 1234560", "────"];
    after = empty;
    const pending = handleSocketCommand("pane.send_text", { ...args, text: body });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    rows = ["› 12345670", "────"];
    await vi.advanceTimersByTimeAsync(350);
    rows = ["› 12345680", "────"];
    await vi.advanceTimersByTimeAsync(400);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(50);
    expect.soft(messageMocks.writePaneMessage).toHaveBeenCalledTimes(2);
    await flushSendTimers();
    // An approximate match is for timing only, never evidence of delivery.
    await expect(pending).resolves.toMatchObject({ reason: "submit_unconfirmed" });
  });

  it("recognizes a tall draft by its unique end before Enter, but requires a prompt afterwards", async () => {
    const ending = "unique final line with a long distinct tail";
    const body = "a".repeat(1_500) + ending;
    typed = [...Array(22).fill("aaaa"), ending, "────"];
    after = empty;
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: body, enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(2);
  });

  it.each(["slow display", "still there", "dropped Enter", "menu", "refused", "next draft", "changed input", "changed target"])(
    "rechecks the same Codex input at three seconds (%s)", async mode => {
      after = echo;
      const done = vi.fn();
      const checkDelivery = await unconfirmed();
      void checkDelivery().then(done);
      await vi.advanceTimersByTimeAsync(299);
      expect(done).not.toHaveBeenCalled();
      if (mode === "slow display") rows = empty;
      await vi.advanceTimersByTimeAsync(500);
      if (mode === "next draft") {
        rows = empty;
        await vi.advanceTimersByTimeAsync(1);
        input++;
        rows = ["› next draft", "────"];
      }
      if (mode === "changed input") input++;
      if (mode === "changed target") messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
        ...messageMocks.writePaneMessage.mock.calls[0][0], agentPid: 88, inputRevision: input,
      } });
      await vi.advanceTimersByTimeAsync(enteredAt + 2_999 - Date.now());
      if (mode === "slow display" || mode === "next draft") {
        expect(done).toHaveBeenCalledExactlyOnceWith(null);
      } else {
        expect(done).not.toHaveBeenCalled();
        const first = messageMocks.writePaneMessage.mock.calls[0][0];
        // The second Enter goes to the same message, one revision after the first.
        if (mode === "dropped Enter") after = empty;
        if (mode === "refused") messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: false, reason: "pending_prompt" });
        if (mode === "menu") {
          let reads = 0;
          terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => reads++ ? ["› 1. Yes", "  2. No", "────"] : echo);
        }
        await vi.advanceTimersByTimeAsync(1);
        expect(done).not.toHaveBeenCalled();
        const again = messageMocks.writePaneMessage.mock.calls.slice(2);
        if (mode === "menu" || mode.startsWith("changed")) expect(again).toEqual([]);
        else expect(again).toEqual([[{ ...first, inputRevision: 8, lastEnterRevision: 9, source: { readOffset: 9 } }, "\r", true]]);
        await vi.advanceTimersByTimeAsync(3_500);
        if (mode === "dropped Enter") expect(done).toHaveBeenCalledExactlyOnceWith(null);
        else if (mode === "still there" || mode === "refused") expect(done).toHaveBeenCalledExactlyOnceWith(retained);
        else expect(done).not.toHaveBeenCalled();
      }
      await vi.advanceTimersByTimeAsync(31_000);
      if (mode === "menu" || mode.startsWith("changed")) expect(done).toHaveBeenCalledExactlyOnceWith(unknown);
      expect(done).toHaveBeenCalledTimes(1);
      expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(["still there", "dropped Enter", "refused"].includes(mode) ? 3 : 2);
    });

  it.each([
    ["1. 表紙を直す", "› 1. 表紙を直す"], ["1) first\x1b[13;2u2) second", "› 1) first", "  2) second"],
    ["前の指示\x1b[13;2u> 1. 引用した行", "› 前の指示", "  > 1. 引用した行"],
    // The editor shows only the end of a long list.
    [Array.from({ length: 30 }, (_, n) => `${n + 1}. ${n + 1} ページの表を直す`).join("\x1b[13;2u"),
      ...Array.from({ length: 12 }, (_, n) => `${n ? " " : "›"} ${n + 19}. ${n + 19} ページの表を直す`)],
    ["1. " + "長い項目の説明。".repeat(12), "› 1. " + "長い項目の説明。".repeat(6), "  " + "長い項目の説明。".repeat(6)],
  ])("presses Enter when the numbered line is the message itself: %s", async (body, ...shown) => {
    typed = ["────", ...shown, "────"];
    after = empty;
    const pending = handleSocketCommand("pane.send_text", { ...args, text: body });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(62_000);
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([body, "\r"]);
  });

  it.each([
    ["1. Yes を押さずに調べて", "› 1. Yes", "  2. No"], ["2. No と答える理由", "  1. Yes", "› 2. No"],
    ["1. Yes を押さずに調べて", "────", "› 1. Yes", "  2. No", "────"],
  ])("does not press Enter in a menu whose choice the message quotes: %s", async (body, ...menu) => {
    typed = ["Allow this?", "", ...menu, "", "Press enter to confirm"];
    const pending = handleSocketCommand("pane.send_text", { ...args, text: body });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(62_000);
    await expect(pending).resolves.toMatchObject({ reason: "pending_prompt", textWritten: true });
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([body]);
  });

  it.each(["sent", "canceled", "slow start"])("defers the retained warning while Codex queues Enter (%s)", async mode => {
    after = [...echo, "Waiting for startup  · esc cancel"];
    const follow = await unconfirmed();
    const done = vi.fn();
    void follow().then(done);
    await vi.advanceTimersByTimeAsync(mode === "slow start" ? 35_000 : 5_000);
    expect.soft(done).not.toHaveBeenCalled();
    rows = echo;
    await vi.advanceTimersByTimeAsync(550);
    expect.soft(done).not.toHaveBeenCalled();
    if (mode !== "canceled") rows = empty;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(done).toHaveBeenCalledExactlyOnceWith(mode === "canceled" ? retained : null);
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([text, "\r"]);
  });

  it("accepts a record even when an old echo is still visible", async () => {
    after = echo;
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const pending = handleSocketCommand("pane.send_text", args);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
  });

  it.each(["history", "menu", "late record", "different process"])(
    "does not warn from a stale or unrelated prompt (%s)", async mode => {
      if (mode === "history") after = [text, "────"];
      if (mode === "menu") after = ["Select a model", "› 1. Current model", "  2. Other model"];
      const checkDelivery = await unconfirmed();
      if (mode === "late record") {
        rows = echo;
        messageMocks.verifyPaneMessage.mockImplementationOnce(() => new Promise(resolve =>
          setTimeout(() => resolve({ confirmed: true }), 120)));
      } else if (mode === "different process") {
        rows = echo;
        messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
          ...messageMocks.writePaneMessage.mock.calls[0][0], agentPid: 88, inputRevision: input,
        } });
      } else rows = [];
      const done = vi.fn();
      void checkDelivery().then(done);
      await vi.advanceTimersByTimeAsync(1_000);
      if (mode === "late record") {
        expect(done).toHaveBeenCalledExactlyOnceWith(null);
      } else {
        expect(done).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(27_800);
        expect(done).toHaveBeenCalledExactlyOnceWith(unknown);
      }
    });

  it.each(["record", "prompt", "retained", "deadline", "no echo", "new input", "stuck reader"])(
    "checks off the send queue until evidence or 30 seconds (%s)", async mode => {
      if (mode === "no echo") { typed = []; after = empty; }
      if (mode === "stuck reader") messageMocks.verifyPaneMessage.mockImplementationOnce(() => new Promise(resolve =>
        setTimeout(() => resolve({ confirmed: false }), 2_000)));
      const done = vi.fn();
      const checkDelivery = await unconfirmed();
      const check = checkDelivery().then(done);
      expect(done).not.toHaveBeenCalled();
      if (mode === "record") messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
      if (mode === "prompt") rows = empty;
      if (mode === "retained") { rows = echo; after = echo; }
      if (mode === "new input") {
        const second = handleSocketCommand("pane.send_text", { sessionId, text: "another message" });
        await vi.dynamicImportSettled();
        await expect(second).resolves.toMatchObject({ unverified: true });
        expect(Date.now() - enteredAt).toBe(1_200);
        rows = echo;
      }
      if (["record", "prompt", "retained"].includes(mode)) {
        await vi.advanceTimersByTimeAsync(mode === "retained" ? 5_300 : 1_000);
        expect(done).toHaveBeenCalledWith(mode === "retained" ? retained : null);
      } else {
        await vi.advanceTimersByTimeAsync(28_799);
        expect(done).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(done).toHaveBeenCalledWith(unknown);
      }
      await check;
      const reads = messageMocks.verifyPaneMessage.mock.calls.length;
      await vi.advanceTimersByTimeAsync(31_000);
      expect(messageMocks.verifyPaneMessage).toHaveBeenCalledTimes(reads);
      expect(messageMocks.writePaneMessage.mock.calls.filter(call => call[2])).toHaveLength(mode === "retained" ? 2 : 1);
    });

  it("reads the saved screen once the tab leaves the display", async () => {
    after = echo;
    const checkDelivery = await unconfirmed();
    const ws = useWorkspaceListStore.getState().workspaces[0];
    const pane = ws.panes[0];
    useWorkspaceListStore.setState({ workspaces: [{ ...ws, panes: [{ ...pane, activeTabId: "in-front",
      tabs: [{ ...pane.tabs[0], id: "in-front", sessionId: "in-front" }, ...pane.tabs] }, ...ws.panes.slice(1)] }] });
    terminalBufferMocks.getTerminalBufferLines.mockClear();
    void checkDelivery();
    await vi.advanceTimersByTimeAsync(500);
    expect(terminalBufferMocks.getTerminalBufferLines).not.toHaveBeenCalled();
  });
});

describe.each(["codex", "claude", "claude-codex"] as const)("consecutive %s sends", kind => {
  const other = "another-session";
  const unknown = "送った文が届いたか確認できませんでした。端末の入力欄を見てください。";
  const remaining = "文が Codex の入力欄に残っていて、まだ送られていません。端末を開き、文を確かめてから Enter を押してください。";
  const notices: string[] = [];
  const recorded = new Set<string>();
  const settled = vi.fn();
  let epoch: number;
  let processId: number;
  let prompt: "hidden" | "cleared" | "retained";

  beforeEach(async () => {
    await Promise.all([
      import("../../src/stores/workspaceStore"), import("../../src/stores/recentInputStore"),
      import("../../src/components/terminal/terminalTurnMarkers"), import("../../src/components/terminal/terminalTurnModel"),
    ]);
    const ws = workspace();
    const tab = ws.panes[0].tabs[0];
    tab.agentKind = kind;
    ws.panes[0].tabs.push({ ...tab, id: "other-tab", sessionId: other });
    mountRunningWorkspace(ws);
    const revisions: Record<string, number> = { [sessionId]: 7, [other]: 90 };
    const prompts = new Map<string, string[]>();
    notices.length = 0;
    recorded.clear();
    epoch = 5;
    processId = 12;
    prompt = "hidden";
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation((id: string) =>
      prompts.get(id) ?? ["› Ask Codex to do anything", "────"]);
    messageMocks.preparePaneMessage.mockImplementation(async (id: string) => ({
      guard: { sessionId: id, sessionEpoch: epoch, sessionRevision: 11, inputRevision: revisions[id],
        attentionId: null, agentKind: kind, agentMessage: true, agentSessionId: "thread",
        agentPid: processId, agentStartedAt: 4, source: { readOffset: revisions[id] } },
    }));
    messageMocks.writePaneMessage.mockImplementation(async (guard, data, submit) => {
      if (!submit) prompts.set(guard.sessionId, ["› " + data, "────"]);
      else if (prompt !== "retained") prompts.set(guard.sessionId, prompt === "cleared" ? ["›", "────"] : []);
      revisions[guard.sessionId]++;
      return { sent: true };
    });
    messageMocks.verifyPaneMessage.mockImplementation(async (_guard, text) => ({ confirmed: recorded.has(text) }));
  });

  async function send(text: string, id = sessionId) {
    const result = await handleSocketCommand("pane.send_text", { sessionId: id, text, enter: true }) as {
      checkDelivery?: () => Promise<string | null | undefined>; confirmed: boolean;
    };
    if (result.checkDelivery) void result.checkDelivery().then(message => {
      settled(text, message);
      if (message) notices.push(message);
    });
    return result;
  }

  it.each(["immediate", "delayed", "both unknown", "other tab", "new epoch", "new process", "older receipt"])(
    "only retires older checks on the same tab after proof (%s)", async mode => {
      const first = send("first");
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(1_000);
      if (mode === "new epoch") epoch++;
      if (mode === "new process") processId++;
      if (!["delayed", "both unknown", "older receipt"].includes(mode)) recorded.add("second");
      const second = send("second", mode === "other tab" ? other : sessionId);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(first).resolves.toMatchObject({ reason: "submit_unconfirmed", confirmed: false });
      await expect(second).resolves.toMatchObject({ confirmed: recorded.has("second") });
      if (mode === "delayed") recorded.add("second");
      if (mode === "older receipt") recorded.add("first");
      await vi.advanceTimersByTimeAsync(1_000);
      if (mode === "immediate" || mode === "delayed") {
        expect.soft(settled).toHaveBeenCalledWith("first", undefined);
        if (mode === "delayed") expect(settled).toHaveBeenCalledWith("second", null);
        const count = messageMocks.verifyPaneMessage.mock.calls.length;
        await vi.advanceTimersByTimeAsync(31_000);
        expect.soft(notices).toEqual([]);
        expect(messageMocks.verifyPaneMessage).toHaveBeenCalledTimes(count);
      } else {
        expect(notices).toEqual([]);
        await vi.advanceTimersByTimeAsync(31_000);
        expect(notices).toEqual(mode === "both unknown" ? [unknown, unknown] : [unknown]);
        expect(settled).toHaveBeenCalledWith(mode === "older receipt" ? "second" : "first", unknown);
      }
      expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual(["first", "\r", "second", "\r"]);
    });

  if (kind === "claude") {
    it("only accepts a newer peer receipt for this tab, and never forwards a retired check", async () => {
      const first = handleSocketCommand("pane.send_text", { sessionId, text: "first", enter: true });
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await first as { checkDelivery: () => Promise<string | null | undefined> };
      const close = vi.fn();
      const postMessage = vi.fn();
      let receive!: (event: { data: unknown }) => void;
      class Channel {
        set onmessage(handler: typeof receive) { receive = handler; }
        close = close;
        postMessage = postMessage;
      }
      vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
      vi.stubGlobal("BroadcastChannel", Channel);
      try {
        const done = result.checkDelivery();
        const receipt = { tabId: "send-tab", sessionId, sessionEpoch: 5, inputRevision: 9,
          agentKind: kind, agentSessionId: "thread", agentPid: 12, agentStartedAt: 4 };
        receive({ data: { ...receipt, tabId: "different-tab" } });
        receive({ data: { ...receipt, inputRevision: 7 } });
        receive({ data: { ...receipt, agentSessionId: "other-thread" } });
        expect(close).not.toHaveBeenCalled();
        receive({ data: receipt });
        await expect(done).resolves.toBeUndefined();
        expect(close).toHaveBeenCalledOnce();
        expect(postMessage).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  }

  if (kind === "codex") {
    it("uses a cleared second prompt but never retracts an observed retention", async () => {
      prompt = "retained";
      const first = send("retained");
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(7_500);
      await first;
      expect(notices).toEqual([remaining]);
      prompt = "hidden";
      const next = send("unreadable");
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(2_000);
      await next;
      prompt = "cleared";
      const last = send("cleared");
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(32_000);
      await expect(last).resolves.toMatchObject({ confirmed: true });
      expect(notices).toEqual([remaining]);
      expect(settled).toHaveBeenCalledWith("unreadable", undefined);
    });
  }
});

describe("safe input when continuing a conversation", () => {
  const rule = "────────────";
  const editor = (text = "") => [rule, "❯ " + text, rule, "? for shortcuts"];
  const menu = ["You've hit your weekly limit", "❯ 1. Use extra usage", "  2. Wait for reset", "Enter to select"];
  const closeMenu = "タブを開いてメニューを閉じてください";
  const message = { text: "続きをお願いします", enter: true };
  const writes = () => messageMocks.writePaneMessage.mock.calls.map(call => call[1]);
  let id: string;
  let seq = 0;
  let rows: string[];
  let afterBody: string[];
  const seat = (value: ReturnType<typeof sampleSeat>) =>
    useSessionAttentionStore.setState({ seatBySession: { [id]: value } });
  beforeEach(() => {
    const ws = workspace();
    id = "continue-" + ++seq;
    ws.panes[0].sessionId = id;
    Object.assign(ws.panes[0].tabs[0], { agentKind: "claude", sessionId: id });
    mountRunningWorkspace(ws);
    seat(sampleSeat("limit"));
    rows = editor();
    afterBody = editor(message.text);
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    messageMocks.preparePaneMessage.mockImplementation(async () => ({ guard: {
      sessionId: id, sessionEpoch: 5, agentMessage: true, agentKind: "claude", agentSessionId: id,
      inputRevision: 7 + writes().length, foreground: ["claude", 12],
    } }));
    messageMocks.writePaneMessage.mockImplementation(async (_guard, _data, submit) => {
      rows = submit ? editor() : afterBody;
      return { sent: true };
    });
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
  });

  async function send(args: Record<string, unknown>, route = "local") {
    const expiresAt = Date.now() + 20_000;
    const pending = handleSocketCommand("pane.send_text", { sessionId: id, ...args }, route === "peer" ? {
      context: { command: "pane.send_text", receivedAt: Date.now(), deadline: expiresAt }, expiresAt,
    } : undefined, route === "external" ? expiresAt : undefined);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(4_000);
    return pending;
  }

  it.each(["local", "peer", "external", "list", "reset", "unreadable", "manual menu", "stale box"])(
    "keeps both text and a separate Enter out of a usage menu (%s)", async mode => {
      seat(mode === "manual menu" ? sampleSeat("idle") : sampleSeat("limit", { limit_reset: mode === "reset" }));
      rows = mode === "unreadable" ? [] : mode === "stale box" ? [...editor(), ...menu] : menu;
      const refused = { sent: false, textWritten: false, enterWritten: false, reason: "limit_menu",
        message: expect.stringContaining(closeMenu) };
      expect(await send({ ...message, requireEmptyPrompt: mode === "list" }, mode)).toMatchObject({ ...refused, restoreDraft: true });
      expect(await send({ text: "", key: "enter" }, mode)).toMatchObject(refused);
      expect(await send({ text: "1" }, mode)).toMatchObject(refused);
      expect(writes()).toEqual([]);
      expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    },
  );

  it.each(["idle", "ended", "unknown"] as const)("sends on the first retry after closing a manual usage menu (%s)", async kind => {
    const earlier = Date.now() - 1_000;
    seat(sampleSeat(kind, { turn_ended_at: kind === "ended" ? earlier : null }));
    const request = { ...message, expectedAgentKind: "claude", expectedAgentSessionId: id };
    const guard = { sessionId: id, sessionEpoch: 5, agentMessage: true, agentKind: "claude", agentSessionId: id, inputRevision: 7 };
    const atMenu = kind === "ended" ? { readOffset: 10 } : null;
    const atSend = kind === "ended" ? { readOffset: 20 } : null;
    messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: { ...guard, source: atMenu } })
      .mockResolvedValue({ guard: { ...guard, source: atSend } });
    rows = menu;
    expect(await send(request)).toMatchObject({ reason: "limit_menu", restoreDraft: true });
    expect(writes()).toEqual([]);

    if (kind === "unknown") seat(sampleSeat("ended", { turn_ended_at: earlier }));
    rows = editor();
    expect(await send(request)).toMatchObject({ confirmed: true });
    expect(writes()).toEqual([message.text, "\r"]);
    for (const [write] of messageMocks.writePaneMessage.mock.calls) {
      expect(write.promptCheck).toBe(atMenu ? "menu" : undefined);
      expect(write.source).toEqual(atMenu);
    }
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({ source: atSend }), message.text);
  });

  it("uses the native limit observation when the window has not received the status yet", async () => {
    seat(sampleSeat("unknown"));
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
      sessionId: id, sessionEpoch: 5, agentMessage: true, agentKind: "claude", agentSessionId: id, inputRevision: 7,
      promptCheck: "limit",
    } });
    rows = [];
    expect(await send(message)).toMatchObject({ reason: "limit_menu", enterWritten: false });
    expect(await send({ text: "", key: "enter" })).toMatchObject({ reason: "limit_menu", enterWritten: false });
    expect(writes()).toEqual([]);
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it("keeps a request to resume a limit-bound conversation guarded after status updates", async () => {
    seat(sampleSeat("ended"));
    rows = editor("書きかけ");
    expect(await send({ ...message, resumeFromLimit: true })).toMatchObject({ reason: "terminal_draft" });
    expect(writes()).toEqual([]);
    rows = editor();
    expect(await send({ ...message, resumeFromLimit: true })).toMatchObject({ confirmed: true });
    expect(writes()).toEqual([message.text, "\r"]);
    for (const [guard] of messageMocks.writePaneMessage.mock.calls) expect(guard.promptCheck).toBe("limit");
  });

  it.each(["idle", "limit"] as const)("keeps numbered text about a usage limit inside the %s editor", async state => {
    seat(sampleSeat(state));
    const text = "\x1b[200~1. 利用上限の表示を直す\n2. アカウントを選ぶ\x1b[201~";
    afterBody = [rule, "❯ 1. 利用上限の表示を直す", "  2. アカウントを選ぶ", rule, "? for shortcuts"];
    expect(await send({ text, enter: true })).toMatchObject({ confirmed: true });
    expect(writes()).toEqual([text, "\r"]);
  });

  it("still refuses a manually opened usage menu with an unnumbered selection", async () => {
    seat(sampleSeat("idle"));
    rows = ["You've hit your weekly limit", "❯ Use extra usage", "  Wait for reset", "Enter to select"];
    expect(await send(message)).toMatchObject({ sent: false, reason: "limit_menu" });
    expect(writes()).toEqual([]);
  });

  it.each(["usage limit", "choose an account"])("keeps earlier output about %s separate from the current approval", async label => {
    seat(sampleSeat("ended"));
    rows = [label, "Do you want to proceed?", "❯ 1. Yes", "  2. No", "Enter to confirm"];
    expect(await send({ ...message, requireEmptyPrompt: true })).toMatchObject({ sent: false, reason: "pending_prompt" });
    expect(writes()).toEqual([]);
  });

  it.each([
    { mode: "multiple lines", route: "external", text: "確認して\nもう一度直してください", echo: ["確認して", "  もう一度直してください"] },
    { mode: "wrapped English", route: "peer", text: "Check the input and 続けてください", echo: ["Check the input", "and 続けてください"] },
    { mode: "collapsed paste", route: "local", text: Array(25).fill("Check all the files").join("\n"), echo: ["[Pasted text #2 +24 lines]"] },
  ])("submits the complete Claude echo after the usage limit resets ($mode)", async ({ route, text, echo }) => {
    seat(sampleSeat("limit", { limit_reset: true }));
    const body = route === "local" ? "\x1b[200~" + text + "\x1b[201~" : text;
    afterBody = [rule, "❯ " + echo[0], ...echo.slice(1), rule, "? for shortcuts"];
    expect(await send({ text: body, enter: true }, route)).toMatchObject({ confirmed: true });
    expect(writes()).toEqual([buildComposerPayload({ text, target: "claude" }).body, "\r"]);
  });

  it.each(["[Pasted text #1 +4 lines]", "[Pasted text #1 +24 lines] extra", "Check all the files"])(
    "does not submit a different or incomplete paste after a usage limit (%s)", async echo => {
      const text = "\x1b[200~" + Array(25).fill("Check all the files").join("\n") + "\x1b[201~";
      afterBody = editor(echo);
      expect(await send({ text, enter: true })).toMatchObject({ sent: false, enterWritten: false, reason: "terminal_draft" });
      expect(writes()).toEqual([text]);
    },
  );

  const longLine = "確認してください。".repeat(500);
  const path = "C:\\Pictures\\sample.png";
  const echoCases = [
    { label: "single-line paste", body: longLine, echo: editor("[Pasted text #1]") },
    { label: "image and two lines", body: "確認して\nもう一度\n" + path, echo: editor("[Image #4] 確認してもう一度") },
    { label: "image and wrapped words", body: "Check the wording and 続けてください\n" + path,
      echo: [rule, "❯ [Image #4] Check the wording", "  and 続けてください", rule] },
    { label: "image and collapsed caption", body: longLine + "\n" + path, echo: editor("[Image #7] [Pasted text #3]") },
    { label: "two images and collapsed lines", body: "one\ntwo\nthree\n" + path + "\n/tmp/other.jpg",
      echo: editor("[Image #4] [Image #5] [Pasted text #1 +2 lines]") },
    { label: "scrolled editor", body: "one\ntwo\nthree\nCheck again\n確認して",
      echo: ["─── ↑ 3 more", "  Check again", "  確認して", rule, "? for shortcuts"] },
  ];
  for (const stop of ["limit", "account"]) {
    it.each(echoCases)("recognizes the submitted Claude text after " + stop + " ($label)", async ({ body, echo }) => {
      if (stop === "account") {
        seat(sampleSeat("error", { error_reason: "result_not_taken" }));
        expect(await send(message)).toMatchObject({ confirmed: true });
        seat(sampleSeat("unknown"));
      } else seat(sampleSeat("limit", { limit_reset: true }));
      const text = "\x1b[200~" + body + "\x1b[201~";
      afterBody = echo;
      expect(await send({ text, enter: true })).toMatchObject({ confirmed: true });
      expect(writes()).toEqual([...(stop === "account" ? [message.text, "\r"] : []), text, "\r"]);
    });
  }

  it.each([
    { label: "missing line count", body: "first\nsecond", echo: editor("[Pasted text #1]") },
    { label: "wrong caption", body: "first\nsecond\n" + path, echo: editor("[Image #4] first other") },
    { label: "extra image", body: "first\nsecond\n" + path, echo: editor("[Image #4] [Image #5] first second") },
    { label: "missing image", body: "check\n" + path + "\n/tmp/other.jpg", echo: editor("[Image #4] check") },
    { label: "repeated image", body: "check\n" + path + "\n/tmp/other.jpg", echo: editor("[Image #4] [Image #4] check") },
    { label: "different ending", body: "one\ntwo\nthree\nfinal line", echo: ["─── ↑ 3 more", "  other line", rule] },
    { label: "unmarked suffix", body: "one\ntwo\nthree\nfinal line", echo: editor("final line") },
  ])("keeps Enter out of an unrelated Claude echo ($label)", async ({ body, echo }) => {
    const text = "\x1b[200~" + body + "\x1b[201~";
    afterBody = echo;
    const pending = handleSocketCommand("pane.send_text", { sessionId: id, text, enter: true });
    await vi.dynamicImportSettled();
    await flushSendTimers();
    expect(await pending).toMatchObject({ sent: false, reason: "terminal_draft", textWritten: true, enterWritten: false });
    expect(writes()).toEqual([text]);
  });

  it("does not treat a scrolled Claude draft as an empty editor before writing", async () => {
    rows = ["─── ↑ 3 more", "  last line", rule];
    expect(await send(message)).toMatchObject({ sent: false, textWritten: false, enterWritten: false });
    expect(writes()).toEqual([]);
  });

  it.each(["timeout", "unreadable"])("rereads a missing snapshot before a separate Enter (%s)", async mode => {
    expect(await send({ text: message.text })).toMatchObject({ unverified: true });
    const missing = vi.fn(() => {
      if (mode === "timeout") return new Promise<string[]>(resolve => setTimeout(() => resolve([]), 400));
      throw new Error("terminal read failed");
    });
    terminalBufferMocks.getTerminalBufferLines.mockReturnValueOnce(rows).mockImplementationOnce(missing);
    expect(await send({ text: "", enter: true })).toMatchObject({ confirmed: true });
    expect(missing).toHaveBeenCalledOnce();
    expect(writes()).toEqual([message.text, "\r"]);
  });

  it.each(["quiet", "status redraw"])("waits for a three-second Claude echo (%s)", async mode => {
    messageMocks.writePaneMessage.mockImplementationOnce(async () => {
      if (mode === "status redraw") rows = ["updated", ...editor()];
      setTimeout(() => { rows = afterBody; }, 3_000);
      return { sent: true };
    });
    const pending = handleSocketCommand("pane.send_text", { sessionId: id, ...message });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(writes()).toEqual([message.text]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toMatchObject({ confirmed: true });
    expect(writes()).toEqual([message.text, "\r"]);
  });

  it("does not submit an echo that appears after the external deadline", async () => {
    messageMocks.writePaneMessage.mockImplementationOnce(async () => {
      rows = ["updated", ...editor()];
      setTimeout(() => { rows = afterBody; }, 3_000);
      return { sent: true };
    });
    const pending = handleSocketCommand("pane.send_text", { sessionId: id, ...message }, undefined, Date.now() + 2_000);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await pending).toMatchObject({ sent: false, textWritten: true, enterWritten: false });
    expect(writes()).toEqual([buildComposerPayload({ text: message.text, target: "claude" }).body]);
  });

  it.each(["menu", "other draft"])("stops the echo wait immediately on a visible %s", async mode => {
    afterBody = mode === "menu" ? menu : editor("別の文");
    const pending = handleSocketCommand("pane.send_text", { sessionId: id, ...message });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(200);
    rows = editor(message.text);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await pending).toMatchObject({ sent: false, reason: mode === "menu" ? "limit_menu" : "terminal_draft" });
    expect(writes()).toEqual([message.text]);
  });

  it("accepts only the complete echo across the rows of a narrow editor", async () => {
    afterBody = [rule, "❯ 続きを", "お願いします", rule, "? for shortcuts"];
    expect(await send(message)).toMatchObject({ confirmed: true });
    expect(writes()).toEqual([message.text, "\r"]);
    rows = [rule, "❯ ", "other text", rule, "? for shortcuts"];
    expect(await send(message)).toMatchObject({ sent: false, reason: "terminal_draft", enterWritten: false });
    expect(writes()).toEqual([message.text, "\r"]);
  });

  it.each(["combined", "staged", "renewed guard"])("checks the menu again before Enter (%s)", async mode => {
    afterBody = menu;
    if (mode === "renewed guard") {
      afterBody = editor(message.text);
      messageMocks.writePaneMessage.mockImplementationOnce(async () => {
        rows = menu;
        return { sent: false, reason: "attention_id" };
      });
      messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
        sessionId: id, sessionEpoch: 5, agentMessage: true, agentKind: "claude", agentSessionId: id, inputRevision: 7,
      } });
    }
    if (mode === "staged") await send({ text: message.text });
    const result = await send(mode === "staged" ? { text: "", enter: true } : message);
    expect(result).toMatchObject({ sent: false, enterWritten: false, reason: "limit_menu", message: expect.stringContaining(closeMenu) });
    expect(writes()).toEqual([message.text]);
  });

  it.each(["ok", "already_running", "limit_record_unavailable", "after body", "started"])(
    "requires a fresh record check after closing the menu (%s)", async mode => {
      rows = menu;
      expect(await send(message)).toMatchObject({ reason: "limit_menu" });
      rows = editor();
      if (mode === "started") seat(sampleSeat("working", { turn_active: true }));
      if (mode === "after body") {
        messageMocks.writePaneMessage.mockImplementationOnce(async () => {
          rows = afterBody;
          return { sent: true };
        }).mockResolvedValueOnce({ sent: false, reason: "already_running" });
      } else if (mode !== "ok") messageMocks.writePaneMessage.mockResolvedValue({ sent: false, reason: mode });
      const result = await send(message);
      if (mode === "ok") {
        expect(result).toMatchObject({ confirmed: true });
        expect(writes()).toEqual([message.text, "\r"]);
      } else if (mode === "limit_record_unavailable") {
        expect(result).toMatchObject({ sent: false, reason: mode, enterWritten: false });
      } else {
        expect(result).toMatchObject({ sent: false, reason: "already_running", enterWritten: false,
          textWritten: mode === "after body", message: expect.stringContaining("もう動いています") });
      }
      if (mode === "started") expect(writes()).toEqual([]);
      for (const [guard] of messageMocks.writePaneMessage.mock.calls) expect(guard.promptCheck).toBe("limit");
    },
  );

  it.each(["approval", "question", "draft", "missing", "after approval", "after draft", "after missing", "ok"])(
    "checks the active question and draft before each list write (%s)", async mode => {
      seat(sampleSeat("ended"));
      const obstacle = mode.includes("approval") ? ["Do you want to proceed?", "❯ 1. Yes", "  2. No"]
        : mode.includes("draft") ? editor("別の文") : [];
      if (mode === "question") seat(sampleSeat("needs_answer"));
      else if (mode.startsWith("after")) afterBody = obstacle;
      else if (mode !== "ok") rows = obstacle;
      const result = await send({ ...message, requireEmptyPrompt: true });
      if (mode === "ok") {
        expect(result).toMatchObject({ confirmed: true });
        expect(writes()).toEqual([message.text, "\r"]);
      } else {
        expect(result).toMatchObject({ sent: false, enterWritten: false, textWritten: mode.startsWith("after"),
          message: expect.any(String), reason: mode.includes("draft") ? "terminal_draft"
            : mode.includes("missing") ? "prompt_unavailable" : "pending_prompt" });
        expect(writes()).toEqual(mode.startsWith("after") ? [message.text] : []);
      }
    },
  );

  it.each(["borderless", "changed draft", "question", "unknown input"])("checks the list's Codex editor too (%s)", async mode => {
    const ws = workspace();
    ws.panes[0].sessionId = id;
    Object.assign(ws.panes[0].tabs[0], { agentKind: "codex", sessionId: id });
    mountRunningWorkspace(ws);
    seat(sampleSeat("cut"));
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
      sessionId: id, sessionEpoch: 5, agentMessage: true, agentKind: "codex", agentSessionId: id, inputRevision: 7,
      lastEnterRevision: mode === "unknown input" ? 6 : 7,
    } });
    rows = ["› Ask a follow-up question", "? for shortcuts"];
    afterBody = mode === "question" ? ["› 1. Yes", "  2. No"]
      : ["› " + (mode === "borderless" ? message.text : "別の文"), "? for shortcuts"];
    const pending = handleSocketCommand("pane.send_text", { sessionId: id, ...message, requireEmptyPrompt: true });
    await vi.dynamicImportSettled();
    await flushSendTimers();
    if (mode === "unknown input") {
      expect(await pending).toMatchObject({ sent: false, reason: "terminal_draft", textWritten: false, enterWritten: false });
      expect(writes()).toEqual([]);
    } else if (mode === "borderless") {
      expect(await pending).toMatchObject({ confirmed: true });
      expect(writes()).toEqual([message.text, "\r"]);
    } else {
      expect(await pending).toMatchObject({ sent: false, enterWritten: false });
      expect(writes()).toEqual([message.text]);
    }
  });

  function openQuestion(kind: "input" | "approval", active = false) {
    seat(sampleSeat("needs_answer", { turn_active: active }));
    useSessionAttentionStore.setState({ attentionBySession: { [id]: {
      sessionId: id, sessionEpoch: 5, sessionRevision: 12, attentionId: "question", kind, detail: null,
      uiState: "waiting", stateSince: 1, occurrenceOrder: 1,
    } } });
    return { expectedAttentionId: "question", expectedSessionEpoch: 5, expectedSessionRevision: 12,
      expectedInputRevision: 7 + writes().length };
  }

  it.each([
    ["account", "input", "number"], ["account", "approval", "key"],
    ["limit", "approval", "number"], ["limit", "input", "enter"],
  ] as const)("answers a guarded %s follow-up (%s, %s) without preparing another message", async (stop, kind, mode) => {
    if (stop === "account") {
      seat(sampleSeat("error", { error_reason: "result_not_taken" }));
      expect(await send(message)).toMatchObject({ confirmed: true });
    } else {
      rows = menu;
      expect(await send(message)).toMatchObject({ reason: "limit_menu" });
    }
    const lock = openQuestion(kind);
    const request = mode === "number" ? { text: "1" }
      : mode === "enter" ? { text: "", enter: true } : { text: "", key: "enter" };
    rows = ["Continue?", "❯ 1. Yes", "  2. No", "Enter to select"];
    messageMocks.preparePaneMessage.mockClear().mockResolvedValue({ guard: null, reason: "pending_prompt" });
    expect(await send({ ...request, ...lock, expectedSessionRevision: 11 })).toMatchObject({ reason: "session_revision" });
    expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
    await send({ ...request, ...lock });
    expect(messageMocks.preparePaneMessage).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledExactlyOnceWith(
      id, mode === "number" ? "1" : "\r", "question", 5, 12, lock.expectedInputRevision,
    );
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it.each(["input", "approval"] as const)("answers a %s mentioning usage limits but refuses an unguarded Enter", async kind => {
    const lock = openQuestion(kind);
    rows = kind === "input" ? ["利用上限に達したらどうしますか", "❯ 1. 待つ", "  2. 中断する", "Enter to select"]
      : ["Change the usage limit", "Do you want to proceed?", "❯ 1. Yes", "  2. No"];
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: null, reason: "pending_prompt" });
    expect(await send({ text: "", enter: true }, "external")).toMatchObject({
      sent: false, reason: "pending_prompt", enterWritten: false,
    });
    expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
    expect(await send({ text: "1", ...lock })).toMatchObject({ queuedBytes: 1 });
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledExactlyOnceWith(id, "1", "question", 5, 12, 7);
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it("forgets an account choice before a new active question can reject preparation", async () => {
    seat(sampleSeat("error", { error_reason: "schedule_not_taken" }));
    expect(await send(message)).toMatchObject({ confirmed: true });
    openQuestion("input", true);
    messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: null, reason: "pending_prompt" });
    expect(await send(message)).toMatchObject({ reason: "pending_prompt" });
    useSessionAttentionStore.setState({ attentionBySession: {} });
    seat(sampleSeat("unknown"));
    rows = [];
    expect(await send(message)).toMatchObject({ confirmed: true });
    expect(writes()).toEqual([message.text, "\r", message.text, "\r"]);
  });

  it.each([
    ["ended", "limit"], ["background", "limit"], ["ended", "screen"], ["ended", "native"],
  ] as const)("checks the first retry even after a resumed reply has finished (%s, %s)", async (kind, source) => {
    if (source !== "limit") seat(sampleSeat("unknown"));
    if (source === "native") messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: false, reason: "limit_menu" });
    else rows = menu;
    expect(await send(message)).toMatchObject({ reason: "limit_menu", textWritten: false, enterWritten: false });
    messageMocks.writePaneMessage.mockClear();
    seat(sampleSeat(kind, { turn_ended_at: Date.now() }));
    rows = editor();
    messageMocks.writePaneMessage.mockImplementationOnce(async guard =>
      guard.promptCheck === "limit" ? { sent: false, reason: "already_running" } : { sent: true });
    expect(await send(message)).toMatchObject({
      sent: false, textWritten: false, enterWritten: false, reason: "already_running",
      message: expect.stringContaining("もう動いています"),
    });
    expect(messageMocks.writePaneMessage).toHaveBeenCalledOnce();
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    messageMocks.writePaneMessage.mockClear();
    expect(await send(message)).toMatchObject({ confirmed: true });
    expect(writes()).toEqual([message.text, "\r"]);
    for (const [guard] of messageMocks.writePaneMessage.mock.calls) expect(guard.promptCheck).toBeUndefined();
  });

  it.each([false, true])("releases a missing limit record only after leaving the limit (still limited=%s)", async limited => {
    rows = menu;
    expect(await send(message)).toMatchObject({ reason: "limit_menu" });
    seat(sampleSeat(limited ? "limit" : "unknown"));
    rows = editor();
    messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: false, reason: "limit_record_unavailable" });
    expect(await send(message)).toMatchObject({ reason: "limit_record_unavailable", textWritten: false, enterWritten: false });
    expect(messageMocks.writePaneMessage.mock.calls[0][0].promptCheck).toBe("limit");
    seat(sampleSeat("unknown"));
    expect(await send(message)).toMatchObject({ confirmed: true });
    for (const [guard] of messageMocks.writePaneMessage.mock.calls.slice(1)) {
      expect(guard.promptCheck).toBe(limited ? "limit" : undefined);
    }
  });

  it.each(["combined", "staged"])("keeps checking the account editor until the second Enter (%s)", async mode => {
    seat(sampleSeat("error", { error_reason: "result_not_taken" }));
    expect(await send(message)).toMatchObject({ confirmed: true });
    seat(sampleSeat("unknown"));
    rows = editor();
    afterBody = ["Continue with", "❯ 1. Personal", "  2. Team"];
    if (mode === "staged") expect(await send({ text: message.text })).toMatchObject({ unverified: true });
    expect(await send(mode === "staged" ? { text: "", enter: true } : message)).toMatchObject({
      reason: "account_choice", enterWritten: false,
    });
    expect(writes()).toEqual([message.text, "\r", message.text]);
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it("stops checking the account editor after the next successful Enter", async () => {
    seat(sampleSeat("error", { error_reason: "result_not_taken" }));
    expect(await send(message)).toMatchObject({ confirmed: true });
    seat(sampleSeat("unknown"));
    expect(await send(message)).toMatchObject({ confirmed: true });
    rows = [];
    expect(await send(message)).toMatchObject({ confirmed: true });
    expect(writes()).toEqual([message.text, "\r", message.text, "\r", message.text, "\r"]);
  });

  it.each(["result_not_taken", "schedule_not_taken"] as const)(
    "does not choose an account on the next send after %s", async error_reason => {
      seat(sampleSeat("error", { error_reason }));
      expect(await send(message)).toMatchObject({ confirmed: true });
      rows = ["Choose an account", "❯ 1. Account A", "  2. Account B"];
      seat(sampleSeat("unknown"));
      expect(await send(message)).toMatchObject({ reason: "account_choice", enterWritten: false });
      rows = [];
      expect(await send({ text: "", enter: true })).toMatchObject({ reason: "account_choice", enterWritten: false });
      expect(writes()).toEqual([message.text, "\r"]);
      expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
      if (error_reason === "result_not_taken") rows = editor();
      else seat(sampleSeat("working", { turn_active: true }));
      expect(await send(message)).toMatchObject({ confirmed: true });
      expect(writes()).toEqual([message.text, "\r", message.text, "\r"]);
    },
  );
});

describe("Claude delivery evidence", () => {
  const text = "\x1b[200~受け取りの確認\x1b[201~";
  const args = { sessionId, text, enter: true };
  const unknown = "送った文が届いたか確認できませんでした。端末の入力欄を見てください。";
  let enteredAt: number;
  let recorded: boolean;

  beforeEach(async () => {
    await Promise.all([
      import("../../src/stores/workspaceStore"), import("../../src/stores/recentInputStore"),
      import("../../src/components/terminal/terminalTurnMarkers"), import("../../src/components/terminal/terminalTurnModel"),
    ]);
    enteredAt = 0;
    recorded = false;
    terminalBufferMocks.getTerminalBufferLines.mockReset()
      .mockReturnValueOnce(["empty"]).mockReturnValue(["› 受け取りの確認", "────"]);
    messageMocks.writePaneMessage.mockImplementation(async (_guard, _data, submit) => {
      if (submit) enteredAt = Date.now();
      return { sent: true };
    });
    messageMocks.verifyPaneMessage.mockImplementation(async () => ({ confirmed: recorded }));
  });

  function target(kind: "claude" | "claude-codex" | "grok") {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = kind;
    mountRunningWorkspace(ws);
  }
  type Result = { checkDelivery?: () => Promise<string | null> };

  it.each(["claude", "claude-codex"] as const)("waits for a delayed %s receipt without blocking or reading its prompt", async kind => {
    target(kind);
    const pending = handleSocketCommand("pane.send_text", args);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1_300);
    const result = await pending as Result;
    expect(Date.now() - enteredAt).toBe(1_200);
    expect(JSON.parse(JSON.stringify(result))).toEqual({ sessionId, bytes: text.length + 1, ok: false,
      confirmed: false, attempts: 1, enterWritten: true, outcome: "unknown", reason: "submit_unconfirmed" });
    expect(result.checkDelivery).toBeTypeOf("function");
    const done = vi.fn();
    void result.checkDelivery!().then(done);
    const count = terminalBufferMocks.getTerminalBufferLines.mock.calls.length;
    expect(count).toBe(3);
    await vi.advanceTimersByTimeAsync(2_300);
    expect(done).not.toHaveBeenCalled();
    recorded = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(done).toHaveBeenCalledExactlyOnceWith(null);
    const reads = messageMocks.verifyPaneMessage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledTimes(reads);
    expect(terminalBufferMocks.getTerminalBufferLines).toHaveBeenCalledTimes(count);
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([text, "\r"]);
  });

  it.each(["staged", "unreadable", "next write"])("reports an unresolved Claude send once at 30 seconds (%s)", async mode => {
    target("claude");
    if (mode === "staged") await handleSocketCommand("pane.send_text", { sessionId, text });
    if (mode === "unreadable") messageMocks.verifyPaneMessage.mockRejectedValue(new Error("busy"));
    const pending = handleSocketCommand("pane.send_text", { ...args, text: mode === "staged" ? "" : text });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(mode === "staged" ? 1_200 : 1_300);
    const result = await pending as Result;
    expect(result.checkDelivery).toBeTypeOf("function");
    const done = vi.fn();
    void result.checkDelivery!().then(done);
    if (mode === "next write") {
      await expect(handleSocketCommand("pane.send_text", { sessionId, text: "next" })).resolves.toMatchObject({ unverified: true });
      expect(Date.now() - enteredAt).toBe(1_200);
    }
    await vi.advanceTimersByTimeAsync(28_799);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledExactlyOnceWith(unknown);
    expect(messageMocks.writePaneMessage.mock.calls.filter(call => call[2])).toHaveLength(1);
  });

  it.each(["claude", "claude-codex"] as const)("says a %s message is queued when the turn outlasts the wait", async kind => {
    target(kind);
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: false, queued: true });
    const pending = handleSocketCommand("pane.send_text", args);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1_300);
    const result = await pending as Result & { confirmed: boolean };
    expect(result.confirmed).toBe(false);
    const done = vi.fn();
    void result.checkDelivery!().then(done);
    await vi.advanceTimersByTimeAsync(28_800);
    expect(done).toHaveBeenCalledExactlyOnceWith("順番待ちに入りました。今の返事が終わると送られます。");
  });

  it("warns again once a queued message has left the queue", async () => {
    target("claude");
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: false, queued: true });
    const pending = handleSocketCommand("pane.send_text", args);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1_300);
    const result = await pending as Result;
    const done = vi.fn();
    void result.checkDelivery!().then(done);
    await vi.advanceTimersByTimeAsync(2_000);
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: false, queued: false });
    await vi.advanceTimersByTimeAsync(26_800);
    expect(done).toHaveBeenCalledExactlyOnceWith(unknown);
  });

  it("follows a Grok record that arrives after the first 1.2 seconds", async () => {
    target("grok");
    const pending = handleSocketCommand("pane.send_text", args);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1_300);
    const record = (await pending as Result).checkDelivery!();
    recorded = true;
    await vi.advanceTimersByTimeAsync(600);
    await expect(record).resolves.toBeNull();
  });

  it.each([
    ["claude", "missing", undefined, 1_600],
    ["claude-codex", "missing", undefined, 1_600],
    ["claude", "stalled check", undefined, 1_850],
    ["claude", "observed", undefined, 8_000],
    ["claude-codex", "observed late", undefined, 8_000],
    ["claude", "missing", 10_000, 9_500],
  ] as const)("bounds the first external %s receipt (%s, caller=%s)", async (kind, monitor, replyTimeoutMs, cutoff) => {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = kind;
    useWorkspaceListStore.setState({ workspaces: [ws] });
    // A direct process probe lets the write proceed before the monitor sees the CLI.
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
      sessionId, sessionEpoch: 5, sessionRevision: 11, attentionId: null, inputRevision: 7, agentMessage: true,
      agentKind: null, agentSessionId: null, foreground: [kind, 12], foregroundStartedAt: 4000,
      source: null, firstRecordAfter: Date.now(),
    } });
    messageMocks.verifyPaneMessage.mockImplementation(async () => {
      const elapsed = Date.now() - enteredAt;
      if (monitor === "stalled check" && elapsed >= 1_500) return new Promise(() => {});
      return { confirmed: false, foregroundObserved: monitor === "observed" || (monitor === "observed late" && elapsed >= 1_400) };
    });
    const done = vi.fn();
    const start = Date.now();
    void handleSocketCommand("pane.send_text", { ...args, replyTimeoutMs }, undefined, start + 25_000).then(done);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(cutoff - 1);
    expect(enteredAt - start).toBe(100);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ok: false, confirmed: false, enterWritten: true, reason: "submit_unconfirmed",
    }));
    const checks = messageMocks.verifyPaneMessage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(25_000);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledTimes(checks);
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([text, "\r"]);
  });

  it.each(["claude", "claude-codex"] as const)("waits for a slow external %s receipt outside the send queue", async kind => {
    target(kind);
    const done = vi.fn();
    const pending = handleSocketCommand("pane.send_text", { ...args, replyTimeoutMs: 35_000 },
      undefined, Date.now() + 25_000).then(done);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1_400);
    expect(done).not.toHaveBeenCalled();
    messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: null, reason: "pending_prompt" });
    await expect(handleSocketCommand("pane.send_text", { sessionId, text: "next" }))
      .resolves.toMatchObject({ sent: false, reason: "pending_prompt" });
    await vi.advanceTimersByTimeAsync(13_700);
    expect(done).not.toHaveBeenCalled();
    recorded = true;
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(done).toHaveBeenCalledExactlyOnceWith({ sessionId, bytes: text.length + 1, ok: true, confirmed: true, attempts: 1 });
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([text, "\r"]);
  });

  it.each([
    ["claude", "initial"], ["claude-codex", "follow-up"], ["claude", "staged"],
  ] as const)("returns as soon as the external %s queue is observed (%s)", async (kind, phase) => {
    target(kind);
    const staged = phase === "staged";
    if (staged) await handleSocketCommand("pane.send_text", { sessionId, text }, undefined, Date.now() + 25_000);
    let queued = phase !== "follow-up";
    messageMocks.verifyPaneMessage.mockImplementation(async () => ({ confirmed: false, queued }));
    const done = vi.fn();
    void handleSocketCommand("pane.send_text", staged ? { sessionId, text: "", key: "enter" } : args,
      undefined, Date.now() + 25_000).then(done);
    await vi.dynamicImportSettled();
    if (!queued) {
      await vi.advanceTimersByTimeAsync(1_300);
      expect(done).not.toHaveBeenCalled();
      queued = true;
    }
    const checks = messageMocks.verifyPaneMessage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(phase === "follow-up" ? 500 : 200);
    expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ok: false, confirmed: false, reason: "submit_unconfirmed", enterWritten: true,
      queued: true, message: "順番待ちに入りました。今の返事が終わると送られます。",
      ...(!staged && { textWritten: true }),
    }));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledTimes(checks + 1);
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([text, "\r"]);
  });

  it.each([
    [undefined, 25_000, 8_000, 0], [10_000, 25_000, 9_500, 0], [35_000, 25_000, 24_500, 0], [undefined, 6_000, 5_500, 0],
    [undefined, 25_000, 8_000, 7_500], [10_000, 25_000, 9_500, 9_000],
  ] as const)("returns an unknown receipt by the caller's deadline (caller=%s, socket=%i, cutoff=%i, delay=%i)", async (replyTimeoutMs, socketMs, cutoff, delay) => {
    target("claude");
    if (delay) messageMocks.writePaneMessage.mockImplementation(async (_guard, _data, submit) => {
      if (submit) await new Promise(resolve => setTimeout(resolve, delay));
      return { sent: true };
    });
    const done = vi.fn();
    void handleSocketCommand("pane.send_text", { ...args, replyTimeoutMs }, undefined, Date.now() + socketMs).then(done);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(cutoff - 1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      confirmed: false, reason: "submit_unconfirmed", enterWritten: true,
    }));
    expect(done.mock.calls[0][0]).not.toHaveProperty("queued");
    expect(done.mock.calls[0][0]).not.toHaveProperty("writeMayHaveOccurred");
    const checks = messageMocks.verifyPaneMessage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledTimes(checks);
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([text, "\r"]);
  });

  it("stops an old relay's slow body at eight seconds and never adds a late Enter", async () => {
    target("claude-codex");
    messageMocks.writePaneMessage.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 9_000));
      return { sent: true };
    });
    const done = vi.fn();
    void handleSocketCommand("pane.send_text", args, undefined, Date.now() + 25_000).then(done);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      reason: "write_unconfirmed", writeMayHaveOccurred: true, enterWritten: null,
    }));
    await vi.advanceTimersByTimeAsync(25_000);
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([text]);
  });

  it("leaves any follow-up to the initiating window for a peer command", async () => {
    target("claude");
    const pending = handleSocketCommand("pane.send_text", args, {
      context: { command: "pane.send_text", receivedAt: Date.now(), deadline: Date.now() + 8_000 }, expiresAt: Date.now() + 8_000,
    });
    await flushSendTimers();
    const outcome = await pending as Result;
    expect(outcome).toMatchObject({ reason: "submit_unconfirmed", enterWritten: true });
    expect(outcome.checkDelivery).toBeUndefined();
    const checks = messageMocks.verifyPaneMessage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledTimes(checks);
  });
});

describe("the CLI that runs in the tab now", () => {
  const writes = () => ipcMocks.writeToSession.mock.calls.map(([, data]) => data);
  function opened(kind: "codex" | "claude", live: string | null, agentSessionId: string | null) {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = kind;
    mountRunningWorkspace(ws);
    const store = usePaneMetadataStore.getState();
    store.setLiveAgent(sessionId, kind, true, { agentSessionId: "A", startedAt: 1000, turnStartedAt: 1500 });
    store.setLiveAgent(sessionId, live, true);
    // The native guard still carries the name of the CLI the tab was opened with.
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { sessionId, sessionEpoch: 5, sessionRevision: 11,
      attentionId: null, inputRevision: 7, agentMessage: true, agentKind: kind, agentSessionId }, reason: null });
  }
  beforeEach(() => usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} }));
  afterEach(() => usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} }));

  it.each(["local", "peer", "external"])("keeps a failed Codex relaunch out of the shell despite an old conversation (%s)", async route => {
    opened("codex", null, "A");
    const store = usePaneMetadataStore.getState();
    store.setLiveAgent(sessionId, "codex", true, { startedAt: 4000 });
    store.setLiveAgent(sessionId, null, true);
    store.setMetadata(sessionId, { processIsShell: true, processTitle: "pwsh.exe", agentKind: "codex", agentSessionId: "A" });
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["PS D:\\work>"]);
    const receivedAt = Date.now();
    const expiresAt = receivedAt + 20_000;
    const result = handleSocketCommand("pane.send_text", { sessionId, text: "続きの依頼", enter: true }, route === "peer" ? {
      context: { command: "pane.send_text", receivedAt, deadline: expiresAt }, expiresAt,
    } : undefined, route === "external" ? receivedAt + 25_000 : undefined);
    await expect(result).resolves.toMatchObject({
      sent: false, reason: "codex_startup_timeout", textWritten: false, enterWritten: false,
      restoreDraft: true, message: expect.stringContaining("文は書き込んでいません"),
    });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it.each(["A", null])("sends plain text to the shell an exited Codex left behind (conversation %s)", async id => {
    opened("codex", null, id);
    let frame = 0;
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => [writes().includes("\r") ? "done" : `PS> ${frame ? "dir" : ""}`, String(Math.min(1, frame++))]);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "dir", enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual(["dir", "\r"]);
    expect(messageMocks.verifyPaneMessage).not.toHaveBeenCalled();
  });

  it("follows the delivery of a Claude started over a Codex tab", async () => {
    opened("codex", "claude", "A");
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["ready"]);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "\x1b[200~a\nb\x1b[201~", enter: true });
    await flushSendTimers();
    expect(await pending).toMatchObject({ reason: "submit_unconfirmed" });
    expect((await pending as { checkDelivery?: unknown }).checkDelivery).toBeDefined();
  });
});

describe("external message line endings", () => {
  const writes = () => ipcMocks.writeToSession.mock.calls.map(([, data]) => data);
  const lines = Array.from({ length: 20 }, (_, i) => (i + 1) + ". line");
  const send = async (text: string, extra: Record<string, unknown> = { enter: true }) => {
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, ...extra }, undefined, Date.now() + 25_000);
    await flushSendTimers();
    return pending;
  };

  beforeEach(() => {
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() =>
      ["────────", ...("› " + (writes()[0] ?? "")).split("\x1b[13;2u"), "────────"]);
  });

  describe.each(["claude", "claude-codex", "codex", "grok", "agy"])("%s", agent => {
    it.each(["\n", "\r\n"])("writes twenty lines as one body and submits once (case %#)", async eol => {
      usePaneMetadataStore.getState().setLiveAgent(sessionId, agent, true);
      const body = lines.join(agent === "codex" ? "\x1b[13;2u" : "\n");
      const result = await send(lines.join(eol) + eol + eol);
      if (agent === "agy") {
        expect(writes()).toEqual(["\x1b[200~" + body + "\x1b[201~", "\r"]);
        expect(messageMocks.verifyPaneMessage).not.toHaveBeenCalled();
      } else {
        const written = agent === "claude" || agent === "claude-codex" ? buildComposerPayload({ text: body, target: "claude" }).body : body;
        expect(writes()).toEqual([written, "\r"]);
        expect(result).toMatchObject({ confirmed: true, attempts: 1 });
        expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId }), body);
      }
    });
  });

  it.each(["claude", "claude-codex"])("pastes the entire external message in %s Vim normal mode", async agent => {
    usePaneMetadataStore.getState().setLiveAgent(sessionId, agent, true);
    const text = "【n1-api】add if x/y dd の字も入れてください。";
    const paste = buildComposerPayload({ text, target: "claude" }).body;
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() =>
      ["────────", "❯ " + (writes().length ? text : ""), "────────", "⏵⏵ auto mode on (shift+tab to cycle)"]);
    expect(await send(text)).toMatchObject({ confirmed: true });
    expect(writes()).toEqual([paste, "\r"]);
  });

  it.each(["\x1b[200~one\ntwo\x1b[201~", "\x1b[B\r", "\r\n", "\t", "a\x03b"])(
    "preserves existing paste delimiters and raw Claude keys (case %#)", async text => {
      usePaneMetadataStore.getState().setLiveAgent(sessionId, "claude", true);
      await send(text);
      expect(writes()).toEqual([text, "\r"]);
    },
  );

  it("preserves every internal Codex line break through a separate Enter", async () => {
    usePaneMetadataStore.getState().setLiveAgent(sessionId, "codex", true);
    const body = ["one  ", "two", "", "three"].join("\x1b[13;2u");
    await send("one  \rtwo\r\n\nthree\r\n", {});
    expect(writes()).toEqual([body]);
    await send("", { key: "enter" });
    expect(writes()).toEqual([body, "\r"]);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId }), body);
  });

  it("keeps spaces and blank lines through a separate Enter and verifies the same body", async () => {
    usePaneMetadataStore.getState().setLiveAgent(sessionId, "claude", true);
    const body = "\nfirst  \n\nlast ";
    await send("\rfirst  \r\r\nlast \n\r", {});
    expect(writes()).toEqual([body]);
    await send("", { key: "enter" });
    expect(writes()).toEqual([body, "\r"]);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId }), body);
  });

  it.each(["claude", "agy"])("drops the only CRLF before encoding a single line for %s", async agent => {
    usePaneMetadataStore.getState().setLiveAgent(sessionId, agent, true);
    await send("line\r\n");
    expect(writes()).toEqual([agent === "claude" ? "\x1b[200~line\x1b[201~" : "line", "\r"]);
  });

  it.each(["\r\n\r", "\n\n", "\x1b[B\x1b[B\r", "\x1b[200~a\r\nb\x1b[201~", "a\x03\rb\r\n", "a\x7f\r\nb"])(
    "leaves control input intact (case %#)", async text => {
      usePaneMetadataStore.getState().setLiveAgent(sessionId, "agy", true);
      await send(text);
      expect(writes()).toEqual([text, "\r"]);
    },
  );

  it.each(["one\r\ntwo\r", "a\tb\t\tc"])("keeps formatted text out of the shell when Codex exits before a conversation (case %#)", async text => {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = "codex";
    mountRunningWorkspace(ws);
    usePaneMetadataStore.getState().setLiveAgent(sessionId, null, true);
    await expect(send(text)).resolves.toMatchObject({
      sent: false, reason: "codex_startup_timeout", textWritten: false, enterWritten: false, restoreDraft: true,
    });
    expect(writes()).toEqual([]);
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
  });

  it("preserves the original shell bytes even with a saved agent", async () => {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = "codex";
    mountRunningWorkspace(ws);
    usePaneMetadataStore.getState().setLiveAgent(sessionId, "codex", true, { agentSessionId: "used", startedAt: 1000, turnStartedAt: 1500 });
    usePaneMetadataStore.getState().setLiveAgent(sessionId, null, true);
    const text = "one\r\ntwo\r";
    await send(text);
    expect(writes()).toEqual([text, "\r"]);
  });

  it("keeps the existing agy paste for a tab-separated table", async () => {
    usePaneMetadataStore.getState().setLiveAgent(sessionId, "agy", true);
    await send("a\tb\r\nc\td\r\n");
    expect(writes()).toEqual(["\x1b[200~a\tb\nc\td\x1b[201~", "\r"]);
  });

  it.each([
    ["codex", "tab", "\t"], ["claude", "down", "\x1b[B"],
    ["claude-codex", "tab", "\t"], ["grok", "down", "\x1b[B"],
  ] as const)("holds only the body when sending %s text followed by %s", async (agent, key, bytes) => {
    usePaneMetadataStore.getState().setLiveAgent(sessionId, agent, true);
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => ["screen " + writes().length]);
    expect(await send("next", { key })).toMatchObject({ confirmed: true });
    expect(writes()).toEqual(["next", bytes]);
    const live = expect.objectContaining({ agentMessage: true });
    expect(messageMocks.writePaneMessage).toHaveBeenNthCalledWith(1, live, "next", false);
    expect(messageMocks.writePaneMessage).toHaveBeenNthCalledWith(2, live, bytes, false, expect.objectContaining({ holdBody: false }));
  });

  it("still queues a message in an empty Codex editor and passes a lone Tab through", async () => {
    usePaneMetadataStore.getState().setLiveAgent(sessionId, "codex", true);
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => writes().length === 0
      ? ["› Ask a follow-up question", "98% context left"] : ["› next", "tab to queue message"]);
    await send("next", { key: "tab" });
    await send("", { key: "tab" });
    expect(writes()).toEqual(["next", "\t", "\t"]);
  });

  it("does not edit the text paired with a navigation key", async () => {
    usePaneMetadataStore.getState().setLiveAgent(sessionId, "grok", true);
    await send("one\rtwo\r\n", { key: "down" });
    expect(writes()).toEqual(["one\rtwo\r\n", "\x1b[B"]);
  });
});

describe("agy sends", () => {
  const writes = () => ipcMocks.writeToSession.mock.calls.map(([, data]) => data);
  function launched() {
    const ws = workspace();
    ws.panes[0].tabs[0].launchEnv = { MYCMUX_LAUNCH_TARGET: "agy" };
    mountRunningWorkspace(ws);
  }
  async function send(args: Record<string, unknown>) {
    const pending = handleSocketCommand("pane.send_text", { sessionId, ...args });
    await flushSendTimers();
    return pending;
  }
  beforeEach(async () => {
    // An earlier test's note can still be waiting for its import.
    await vi.dynamicImportSettled();
    ipcMocks.noteNamingText.mockClear();
    launched();
  });

  it.each([false, true])("records a staged message once after Enter (screen readable=%s)", async readable => {
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => {
      if (!readable) throw new Error("unavailable");
      return ["> 国語の動画を直す"];
    });
    const text = "国語の動画を直す";
    await send({ text });
    expect(ipcMocks.noteNamingText).not.toHaveBeenCalled();
    await send({ text: "", ...(readable ? { key: "enter" } : { enter: true }) });
    await vi.dynamicImportSettled();
    expect(writes()).toEqual([text, "\r"]);
    expect(ipcMocks.noteNamingText).toHaveBeenCalledExactlyOnceWith(sessionId, text, undefined, undefined);
    await send({ text: "", enter: true });
    expect(ipcMocks.noteNamingText).toHaveBeenCalledTimes(1);
  });

  it("does not count the staged text if Enter is refused", async () => {
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockReturnValue(["> one"]);
    await send({ text: "one" });
    messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: false, reason: "input_revision" });
    await expect(send({ text: "", enter: true })).resolves.toMatchObject({ enterWritten: false });
    expect(ipcMocks.noteNamingText).not.toHaveBeenCalled();
  });

  it("ignores a saved agy title on a restored shell", async () => {
    const ws = workspace();
    ws.panes[0].tabs[0].lastProcess = "agy";
    mountRunningWorkspace(ws);
    usePaneMetadataStore.getState().setLiveAgent(sessionId, null, true);
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() =>
      [writes().includes("\r") ? "done" : writes().length ? "PS> one two" : "PS>"]);
    await expect(send({ text: "one\ntwo", enter: true })).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual(["one\ntwo", "\r"]);
    expect(messageMocks.verifyPaneMessage).not.toHaveBeenCalled();
  });

  it("writes several lines from outside as one paste and never calls a moving screen delivery", async () => {
    let frame = 0;
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => writes().length === 2 ? [`working ${frame++}`] : ["> one two"]);
    await expect(send({ text: "one\r\ntwo\n", enter: true })).resolves.toMatchObject({
      ok: false, confirmed: false, enterWritten: true, reason: "delivery_unverifiable",
      message: expect.stringContaining("agy"),
    });
    expect(writes()).toEqual(["\x1b[200~one\ntwo\x1b[201~", "\r"]);
    expect(messageMocks.preparePaneMessage).toHaveBeenCalledExactlyOnceWith(sessionId, false, false);
    expect(messageMocks.verifyPaneMessage).not.toHaveBeenCalled();
  });

  it("still says so when the screen does not move after Enter", async () => {
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => writes().length ? ["> one"] : ["> "]);
    await expect(send({ text: "one", enter: true })).resolves.toMatchObject({ confirmed: false, reason: "submit_unconfirmed" });
    expect(writes()).toEqual(["one", "\r"]);
  });

  it.each([{ text: "body" }, { text: "", enter: true }, { text: "", key: "up" }])(
    "rejects a conversation pin even with a stale agy binding (%#)", async request => {
      ipcMocks.readAgentSessionMappings.mockResolvedValue({ [sessionId]: { agent_kind: "claude", session_id: "old" } });
      messageMocks.preparePaneMessage.mockResolvedValue({ guard: { sessionId, agentSessionId: "old" } });
      await expect(send({ ...request, expectedAgentSessionId: "old" })).resolves.toMatchObject({
        sent: false, reason: "target_changed", textWritten: false, enterWritten: false,
        message: expect.stringContaining("この AI では会話を確かめられません"),
      });
      expect(writes()).toEqual([]);
      expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
    },
  );

  it("does not confirm a lone Enter either, but still confirms a navigation key", async () => {
    let frame = 0;
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => [`frame ${frame++}`]);
    await expect(send({ text: "", enter: true })).resolves.toMatchObject({ confirmed: false });
    await expect(send({ text: "", key: "up" })).resolves.toMatchObject({ confirmed: true });
  });
});

describe("Codex submit timing", () => {
  const writes = () => ipcMocks.writeToSession.mock.calls.map(([, data]) => data);
  beforeEach(() => {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = "codex";
    mountRunningWorkspace(ws);
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockReturnValueOnce(["prompt"]).mockReturnValue(["echo"]);
  });
  afterEach(flushSendTimers);

  const short = "first\x1b[13;2usecond";
  it.each([
    { mode: "stable", text: short, delay: 400 },
    { mode: "unreadable", text: short, delay: 400 },
    { mode: "staged", text: short, delay: 400 },
    { mode: "no marker", text: "test".repeat(278), delay: 8000 },
  ])("leaves the paste burst before one Enter ($mode)", async ({ mode, text, delay }) => {
    if (mode === "unreadable") {
      terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => { throw new Error("busy"); });
    }
    if (mode === "staged") {
      await handleSocketCommand("pane.send_text", { sessionId, text });
      await vi.advanceTimersByTimeAsync(80);
    }
    const pending = handleSocketCommand("pane.send_text", mode === "staged"
      ? { sessionId, text: "", key: "enter" } : { sessionId, text, enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(delay - (mode === "staged" ? 80 : 0) - 1);
    expect(writes()).toEqual([text]);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes()).toEqual([text, "\r"]);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: false, attempts: 1, reason: "submit_unconfirmed" });
    expect(writes()).toEqual([text, "\r"]);
  });

  it.each([5000, 20000])("waits for %i characters and a quiet prompt even across split paste markers", async size => {
    let rows = ["› Ask Codex"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const text = "a".repeat(size);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await vi.dynamicImportSettled();
    rows = ["› [Pasted Content 1500 chars]"];
    await vi.advanceTimersByTimeAsync(4_000);
    expect(writes()).toHaveLength(1);
    rows = ["› [Pasted Content 1500", "  chars]aa[Pasted Content " + (size - 1502) + " chars]", "─────"];
    await vi.advanceTimersByTimeAsync(399);
    expect(writes()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(201);
    expect(writes()).toEqual([text, "\r"]);
    await flushSendTimers();
    await pending;
  });

  it.each([true, false])("rechecks the destination after a throttled timer (replaced=%s)", async replaced => {
    const schedule = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback, delay, ...args) =>
      schedule(callback, delay === 300 ? 12_000 : delay, ...args)) as typeof setTimeout);
    try {
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: "hello", enter: true });
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writes()).toEqual(["hello"]);
      if (replaced) {
        const next = workspace();
        next.panes[0].tabs[0].id = "new-tab";
        useWorkspaceListStore.setState({ workspaces: [next] });
      }
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject(replaced
        ? { reason: "target_changed", enterWritten: false }
        : { reason: "submit_unconfirmed", attempts: 1 });
      expect(writes()).toEqual(replaced ? ["hello"] : ["hello", "\r"]);
    } finally {
      timer.mockRestore();
    }
  });

  it("counts from the completed write and includes time spent polling", async () => {
    const text = "hello";
    let rows = ["prompt"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    ipcMocks.writeToSession.mockImplementationOnce(() => new Promise<void>(resolve => setTimeout(resolve, 200)));
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(750);
    expect(writes()).toEqual([text]);
    rows = ["echo"];
    await vi.advanceTimersByTimeAsync(100);
    expect(writes()).toEqual([text, "\r"]);
    await flushSendTimers();
    await pending;
  });

  it("checks the target again when it disappears after the echo settles", async () => {
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "hello", enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(150);
    useWorkspaceListStore.setState({ workspaces: [] });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ reason: "target_changed", textWritten: true, enterWritten: false });
    expect(writes()).toEqual(["hello"]);
  });

  const image = "D:\\work\\attachments\\20261222\\" + "a".repeat(32) + ".png";
  const newline = "\x1b[13;2u";
  it.each([
    ["image alone", "", 1],
    ["caption", "look", 1],
    ["three images", "look", 3],
    ["multiple lines", "one" + newline + "two", 1],
  ] as const)("waits for the Codex image path burst before one Enter (%s)", async (_, body, count) => {
    const paths = Array.from({ length: count }, (_, i) => image.replace(".png", " " + i + ".png"));
    const parts = [...(body ? [body] : []), ...paths];
    const text = parts.join(newline);
    let shown = "Ask Codex";
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => ["› " + shown, "────"]);
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await vi.dynamicImportSettled();
    if (body) {
      expect(writes()).toEqual([body]);
      shown = body.split(newline).join("");
      await vi.advanceTimersByTimeAsync(399);
      expect(writes()).toEqual([body]);
      await vi.advanceTimersByTimeAsync(101);
    } else shown = "";
    for (let i = 0; i < count; i++) {
      expect(writes()).toEqual(parts.slice(0, parts.length - count + i + 1));
      await vi.advanceTimersByTimeAsync(900);
      expect(writes().at(-1)).toBe(paths[i]);
      shown += " [Image #" + (i + 3) + "]";
      await vi.advanceTimersByTimeAsync(900);
    }
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([...parts, "\r"]);
    expect(messageMocks.writePaneMessage.mock.calls.map(([guard, , submit]) => guard.inputRevision + Number(submit)))
      .toEqual([...parts, "\r"].map((_, i) => 7 + i));
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({ inputRevision: 7 + parts.length - 1 }), text);
  });

  it.each(["absent", "prefix", "directory"])("keeps a requested output path in the text (%s)", async mode => {
    const path = "D:/out/chart.png";
    const text = "次の場所に図を書き出してください" + newline + path;
    ipcMocks.resolveLocalPathLinks.mockResolvedValueOnce([mode === "absent" ? null
      : { existingPrefix: mode === "prefix" ? "D:/out" : path, isDir: mode === "directory" }]);
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() =>
      writes().length ? ["› 次の場所に図を書き出してください", path, "────"] : ["› Ask Codex", "────"]);
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const result = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ confirmed: true });
    expect(ipcMocks.resolveLocalPathLinks).toHaveBeenCalledWith([path]);
    expect(writes()).toEqual([text, "\r"]);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({ codexImageCount: 0 }), text);
  });

  it("encodes a plain multiline Codex caption but verifies the normalized text and image path", async () => {
    const text = "one\r\ntwo\r\n" + image + "\r\n";
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => writes().length === 0
      ? ["› Ask Codex", "────"] : ["› one", "two", writes().includes(image) ? "[Image #1]" : "", "────"]);
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const result = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual(["one" + newline + "two", image, "\r"]);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(
      expect.objectContaining({ codexImageCount: 1 }), "one\ntwo\n" + image);
  });

  it("preserves an output path immediately before a real attachment", async () => {
    const output = "/tmp/new chart.png";
    const body = "save to" + newline + output;
    const text = body + newline + image;
    ipcMocks.resolveLocalPathLinks.mockResolvedValueOnce([null, { existingPrefix: image, isDir: false }]);
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => writes().length === 0
      ? ["› Ask Codex", "────"] : ["› save to", output, writes().includes(image) ? "[Image #5]" : "", "────"]);
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const result = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([body, image, "\r"]);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({ codexImageCount: 1 }), text);
  });

  it("does not submit a missing attachment saved by the composer as literal text", async () => {
    const path = "/tmp/.mycmux/attachments/20261222/input.png";
    ipcMocks.resolveLocalPathLinks.mockResolvedValue([]);
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() =>
      writes().length ? ["› " + path, "────"] : ["› Ask Codex", "────"]);
    const result = handleSocketCommand("pane.send_text", { sessionId, text: path, enter: true });
    await flushSendTimers();
    await expect(result).resolves.toMatchObject({ reason: "codex_image_failed", restoreDraft: true });
    expect(ipcMocks.resolveLocalPathLinks).not.toHaveBeenCalled();
    expect(writes()).toEqual([path]);
  });

  it.each(["one", "three", "path only", "timeout", "changed question"])(
    "checks each Codex answer attachment before submitting the pinned question (%s)", async mode => {
      const question = {
        interventionId: "answer", ptySessionId: sessionId, ptyInstanceId: "instance", ptyGeneration: 5,
        agentSessionId: "conversation", promptEventId: "q", promptHash: "hash", sourceRevision: 13, ptyInputRevision: 7,
      };
      const paths = mode === "one" ? [image] : [image, "/tmp/b.png", "/tmp/c.png"];
      const send = () => handleSocketCommand("pane.send_text", {
        sessionId, text: ["check", ...paths].join("\n"), enter: true, codexImageAnswer: question,
        expectedAgentKind: "codex", expectedAgentSessionId: "conversation",
      });
      const empty = ["› Ask Codex", "────"];
      let rows = empty;
      const written: string[] = [];
      let revision = 7;
      terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
      ipcMocks.getSessionInputRevision.mockImplementation(async () => revision);
      messageMocks.sendIntervention.mockImplementation(async (expectation, action) => {
        if (expectation.ptyInputRevision !== revision) return { type: "conflict" };
        if (mode === "changed question" && action.text === paths[1]) return { type: "conflict" };
        revision++;
        if (action.type === "submitImageReply") {
          written.push("\r");
          rows = empty;
        } else {
          written.push(action.text);
          const preview = written.slice(1).map((part, i) =>
            mode === "path only" && i === 1 ? part : "[Image #" + (i + 1) + "]");
          rows = ["› check", ...preview, "────"];
          if (mode === "timeout" && action.text === paths[1]) return { type: "indeterminatePartial" };
        }
        return { type: "writtenUnconfirmed" };
      });
      const pending = send();
      await vi.dynamicImportSettled();
      await flushSendTimers();
      expect(messageMocks.preparePaneMessage).not.toHaveBeenCalled();
      expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
      expect(messageMocks.sendIntervention.mock.calls.map(([guard]) => guard)).toEqual(
        messageMocks.sendIntervention.mock.calls.map((_, i) => ({
          ...question, interventionId: "answer-" + (7 + i), ptyInputRevision: 7 + i,
        })),
      );
      if (mode === "one" || mode === "three") {
        await expect(pending).resolves.toMatchObject({ enterWritten: true });
        expect(written).toEqual(["check", ...paths, "\r"]);
        return;
      }
      await expect(pending).resolves.toMatchObject({
        sent: false, reason: mode === "changed question" ? "target_changed" : "codex_image_failed",
        restoreDraft: true, enterWritten: false,
      });
      expect(written).toEqual(["check", ...paths.slice(0, mode === "changed question" ? 1 : 2)]);
      const attempts = messageMocks.sendIntervention.mock.calls.length;
      await expect(send()).resolves.toMatchObject({ reason: "codex_draft_remaining" });
      const brief = { ...question, agentKind: "codex", ptyInputRevision: revision } as unknown as LiveSessionBrief;
      await expect(runIntervention(brief, { type: "replyText", text: "without images" })).resolves
        .toMatchObject({ type: "rejectedBeforeWrite", reason: expect.stringContaining("端末に文が残っています") });
      expect(messageMocks.sendIntervention).toHaveBeenCalledTimes(attempts);
      rows = empty;
      await handleSocketCommand("pane.send_text", { sessionId, text: "next" });
      expect(writes()).toEqual(["next"]);
    });

  it.each([1, 3])("checks each of %i image markers across twenty consecutive sends", async count => {
    const paths = Array.from({ length: count }, (_, i) => "/tmp/picture " + i + ".png");
    const empty = ["────", "› Ask Codex", "────"];
    let rows = empty;
    let input = 7;
    let markers: string[] = [];
    const source = { readOffset: 100 };
    const guard = { sessionId, sessionEpoch: 5, attentionId: null, agentMessage: true, agentKind: "codex",
      agentSessionId: "conversation", foreground: ["codex", 31], source };
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    messageMocks.preparePaneMessage.mockImplementation(async () => ({ guard: { ...guard, inputRevision: input } }));
    messageMocks.writePaneMessage.mockImplementation(async (receipt, part, submit) => {
      if (receipt.inputRevision + Number(submit) !== input) return { sent: false, reason: "input_revision" };
      input++;
      if (submit) {
        rows = empty;
        markers = [];
      } else {
        if (part !== "check") markers.push("[Image #" + (markers.length + 1) + "]");
        rows = ["────", "› check", ...markers, "────"];
      }
      return { sent: true };
    });
    for (let n = 1; n <= 20; n++) {
      const text = ["check", ...paths].join(newline);
      const result = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(result).resolves.toMatchObject({ confirmed: true, attempts: 1 });
      expect(messageMocks.writePaneMessage.mock.calls.slice(-(count + 2)).map(call => call[1])).toEqual(["check", ...paths, "\r"]);
      expect(messageMocks.verifyPaneMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ source, inputRevision: input - 2 }), text);
    }
    expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(20 * (count + 2));
  });

  it.each([1, 3])("reads the full tall caption and checks all %i markers before Enter", async count => {
    const lines = Array.from({ length: 35 }, (_, i) => "Line " + i + " of the caption");
    const body = lines.join(newline);
    const paths = Array.from({ length: count }, (_, i) => image.replace(".png", i + ".png"));
    const markers: string[] = [];
    let rows = ["› Ask Codex", "────"];
    const reads: number[] = [];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation((_id, size: number) => {
      if (writes().length && writes().at(-1) !== "\r") reads.push(size);
      return rows.slice(-size);
    });
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: [body, ...paths].join(newline), enter: true });
    await vi.dynamicImportSettled();
    rows = ["› " + lines[0], ...lines.slice(1), "────"];
    await vi.advanceTimersByTimeAsync(600);
    for (const path of paths) {
      expect(writes().at(-1)).toBe(path);
      markers.push("[Image #" + (markers.length + 1) + "]");
      rows = ["› " + lines[0], ...lines.slice(1), ...markers, "────"];
      await vi.advanceTimersByTimeAsync(900);
    }
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([body, ...paths, "\r"]);
    expect(Math.min(...reads)).toBeGreaterThanOrEqual(rows.length);
  });

  it.each(["unchanged", "lost image", "changed caption"])("checks a clipped image tail at a separate Enter (%s)", async mode => {
    const lines = Array.from({ length: 158 }, (_, i) => "Line " + i + " of the caption");
    const body = lines.join(newline);
    const paths = [image, image, image];
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation((_id, size: number) => rows.slice(-size));
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: [body, ...paths].join(newline) });
    await vi.dynamicImportSettled();
    rows = ["› " + lines[0], ...lines.slice(1), "────", "? for shortcuts"];
    await vi.advanceTimersByTimeAsync(600);
    const markers: string[] = [];
    for (let i = 0; i < paths.length; i++) {
      expect(writes().at(-1)).toBe(paths[i]);
      markers.push("[Image #" + (i + 1) + "]");
      rows = ["› " + lines[0], ...lines.slice(1), ...markers, "────", "? for shortcuts"];
      await vi.advanceTimersByTimeAsync(900);
    }
    await expect(pending).resolves.toMatchObject({ unverified: true });
    if (mode === "lost image") markers.shift();
    if (mode === "changed caption") lines[lines.length - 1] = "other text";
    rows = [...lines.slice(-12), ...markers, "────", "? for shortcuts"];
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const enter = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter" });
    await flushSendTimers();
    if (mode === "unchanged") {
      await expect(enter).resolves.toMatchObject({ confirmed: true });
      expect(writes()).toEqual([body, ...paths, "\r"]);
    } else {
      await expect(enter).resolves.toMatchObject({ reason: "codex_image_failed", enterWritten: false });
      expect(writes()).toEqual([body, ...paths]);
    }
  });

  it.each(["before caption", "before Enter"])("retries one unreadable image snapshot %s", async stage => {
    let failed = false;
    let markerSince: number | undefined;
    let settled = false;
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => {
      const count = writes().length;
      if (!failed && (stage === "before caption" ? count === 0 : count === 2 && settled)) {
        failed = true;
        throw new Error("busy");
      }
      if (!count) return ["› Ask Codex", "────"];
      if (count === 1) return ["› look", "────"];
      markerSince ??= Date.now();
      settled = Date.now() - markerSince >= 800;
      return ["› look", "[Image #1]", "────"];
    });
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "look" + newline + image, enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(failed).toBe(true);
    expect(writes()).toEqual(["look", image, "\r"]);
  });

  it("waits past the shared image deadline while Codex is still drawing a path", async () => {
    const paths = [1, 2, 3].map(i => image.replace(".png", i + ".png"));
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: ["look", ...paths].join(newline), enter: true });
    await vi.dynamicImportSettled();
    rows = ["› look", "────"];
    await vi.advanceTimersByTimeAsync(600);
    rows = ["› look", paths[0].slice(0, 12), "────"];
    await vi.advanceTimersByTimeAsync(8_000);
    rows = ["› look", paths[0], "────"];
    await vi.advanceTimersByTimeAsync(8_000);
    const markers: string[] = [];
    for (const [i, path] of paths.entries()) {
      expect(writes().at(-1)).toBe(path);
      markers.push("[Image #" + (i + 1) + "]");
      rows = ["› look", ...markers, "────"];
      await vi.advanceTimersByTimeAsync(900);
    }
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual(["look", ...paths, "\r"]);
  });

  it("starts the image deadline after a long caption has finished drawing", async () => {
    const caption = "a".repeat(19_900) + "this is the complete end of the long caption";
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: caption + newline + image, enter: true });
    await vi.dynamicImportSettled();
    rows = ["› a", "────"];
    await vi.advanceTimersByTimeAsync(21_000);
    expect(writes()).toEqual([caption]);
    rows = [caption.slice(-100), "────"];
    await vi.advanceTimersByTimeAsync(600);
    expect(writes()).toEqual([caption, image]);
    await vi.advanceTimersByTimeAsync(13_500);
    expect(writes()).toEqual([caption, image]);
    rows = [caption.slice(-90), "[Image #1]", "────"];
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(writes()).toEqual([caption, image, "\r"]);
  });

  it.each([20_000, 25_000])("reserves four seconds of a %i ms deadline while a caption is still drawing", async budget => {
    const caption = "a".repeat(3_000);
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const receivedAt = Date.now();
    const expiresAt = receivedAt + budget;
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: caption + newline + image, enter: true },
      budget === 20_000 ? { context: { command: "pane.send_text", receivedAt, deadline: expiresAt }, expiresAt } : undefined,
      budget === 25_000 ? expiresAt : undefined);
    await vi.dynamicImportSettled();
    rows = ["› a", "────"];
    await vi.advanceTimersByTimeAsync(budget - 4_000);
    await expect(pending).resolves.toMatchObject({ sent: false, reason: "codex_image_failed",
      textWritten: true, enterWritten: false, restoreDraft: true });
    rows = ["› " + caption, "────"];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(writes()).toEqual([caption]);
  });

  it.each(["normal", "changed"])("checks all markers again at a separate Enter (%s)", async mode => {
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const text = "\x1b[200~look\n" + image + "\x1b[201~";
    const pending = handleSocketCommand("pane.send_text", { sessionId, text });
    await vi.dynamicImportSettled();
    rows = ["› look", "────"];
    await vi.advanceTimersByTimeAsync(600);
    rows = ["› look [Image #3]", "────"];
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toMatchObject({ unverified: true });
    expect(writes()).toEqual(["look", image]);
    if (mode === "changed") rows = ["› look", image, "────"];
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const submit = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter" });
    await flushSendTimers();
    if (mode === "changed") {
      await expect(submit).resolves.toMatchObject({ sent: false, enterWritten: false, restoreDraft: true });
      expect(writes()).toEqual(["look", image]);
    } else {
      await expect(submit).resolves.toMatchObject({ confirmed: true });
      expect(writes()).toEqual(["look", image, "\r"]);
    }
  });

  it("stops while the image is loading when a keystroke changes the prompt", async () => {
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    ipcMocks.getSessionInputRevision.mockResolvedValue(8);
    const result = handleSocketCommand("pane.send_text", { sessionId, text: "look" + newline + image, enter: true });
    await vi.dynamicImportSettled();
    rows = ["› look", "────"];
    await vi.advanceTimersByTimeAsync(500);
    expect(writes()).toEqual(["look", image]);
    rows = ["› look x", "────"];
    ipcMocks.getSessionInputRevision.mockResolvedValue(10);
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toMatchObject({ reason: "input_revision", restoreDraft: true, enterWritten: false });
    expect(writes()).toEqual(["look", image]);
  });

  it.each(["path", "blank", "missing", "duplicate", "extra", "history", "unreadable", "changed"])(
    "never submits an incomplete Codex attachment (%s)", async mode => {
      const text = ["look", image, image].join(newline);
      let rows = ["› Ask Codex", "────"];
      terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
      const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
      await vi.dynamicImportSettled();
      rows = ["› look", "────"];
      await vi.advanceTimersByTimeAsync(600);
      expect(writes()).toEqual(["look", image]);
      rows = ["› look", "[Ima", "ge #1]", "────"];
      await vi.advanceTimersByTimeAsync(950);
      expect(writes()).toEqual(["look", image, image]);
      const first = "› look [Image #1]";
      rows = mode === "blank" ? ["›", "────"] : mode === "unreadable" ? []
        : mode === "missing" ? [first, "────"]
        : mode === "history" ? ["› [Image #2]", "────", first, "────"]
        : mode === "path" ? [first, image, "────"]
        : mode === "changed" ? ["› other [Image #1] [Image #2]", "────"]
        : [first, mode === "extra" ? "[Image #2] [Image #3]" : "[Image #1]", "────"];
      ipcMocks.getSessionInputRevision.mockResolvedValue(10);
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ sent: false, confirmed: false, reason: "codex_image_failed",
        textWritten: true, enterWritten: false, restoreDraft: true, message: expect.stringContaining("画像を付けられませんでした") });
      expect(writes()).toEqual(["look", image, image]);
      expect(messageMocks.verifyPaneMessage).not.toHaveBeenCalled();
    },
  );

  it.each(["first path", "second path", "enter"])("stops for a keystroke before %s without rebasing onto it", async step => {
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const stop = step === "first path" ? 1 : step === "second path" ? 2 : 3;
    let calls = 0;
    messageMocks.writePaneMessage.mockImplementation(async (guard, data, submit) => {
      expect(guard.inputRevision + Number(submit)).toBe(7 + calls);
      if (calls++ === stop) return { sent: false, reason: "PTY_INPUT_REVISION_CONFLICT:12" };
      await ipcMocks.writeToSession(sessionId, data);
      rows = ["› look" + ["", " [Image #1]", " [Image #1] [Image #2]"][calls - 1], "────"];
      return { sent: true };
    });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: ["look", image, image].join(newline), enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ sent: false, textWritten: true, enterWritten: false, restoreDraft: true,
      message: expect.stringContaining("入力") });
    expect(writes()).toEqual(["look", image, image].slice(0, stop));
  });

  it.each(["late marker", "no marker"])("refuses a partial paste before the peer expires (%s)", async mode => {
    const receivedAt = Date.now();
    const expiresAt = receivedAt + 20_000;
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const result = handleSocketCommand("pane.send_text", { sessionId, text: "look" + newline + image, enter: true }, {
      context: { command: "pane.send_text", receivedAt, deadline: expiresAt }, expiresAt,
    });
    await vi.dynamicImportSettled();
    // The caption consumes enough time for the peer reserve to cut the image wait short.
    await vi.advanceTimersByTimeAsync(1_500);
    rows = ["› look", "────"];
    await vi.advanceTimersByTimeAsync(14_000);
    expect(writes()).toEqual(["look", image]);
    if (mode === "late marker") rows = ["› look [Image #1]", "────"];
    await vi.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toMatchObject({ sent: false, reason: "codex_image_failed",
      textWritten: true, enterWritten: false, restoreDraft: true });
    rows = ["› look [Image #1]", "────"];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(writes()).toEqual(["look", image]);
  });

  it("checks a partial draft from a previous window before writing to a bound Codex", async () => {
    const key = "mycmux.codexPartialDraft.v1:" + sessionId;
    const values = new Map([[key, "5"]]);
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => values.get(name) ?? null,
      removeItem: (name: string) => values.delete(name),
    });
    try {
      messageMocks.preparePaneMessage.mockResolvedValue({ guard: {
        sessionId, sessionEpoch: 5, inputRevision: 9, agentKind: "codex", agentSessionId: "thread", agentMessage: true,
      } });
      terminalBufferMocks.getTerminalBufferLines.mockReset().mockReturnValue(["› unsent caption", "────"]);
      for (const text of ["next", ""]) {
        await expect(handleSocketCommand("pane.send_text", { sessionId, text, enter: true })).resolves
          .toMatchObject({ reason: "codex_draft_remaining", textWritten: false, enterWritten: false });
      }
      expect(writes()).toEqual([]);
      expect(values.get(key)).toBe("5");
      terminalBufferMocks.getTerminalBufferLines.mockImplementation(() =>
        [writes().length === 1 ? "› next" : "› Ask Codex", "────"]);
      messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
      const next = handleSocketCommand("pane.send_text", { sessionId, text: "next", enter: true });
      await flushSendTimers();
      await next;
      expect(writes()).toEqual(["next", "\r"]);
      expect(values.has(key)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["approval", "input"] as const)("answers a guarded %s without forgetting a failed attachment", async kind => {
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const failed = handleSocketCommand("pane.send_text", { sessionId, text: image, enter: true });
    await vi.dynamicImportSettled();
    rows = ["› " + image, "────"];
    await flushSendTimers();
    await expect(failed).resolves.toMatchObject({ reason: "codex_image_failed" });
    rows = ["› 1. Yes", "  2. No", "────"];
    useSessionAttentionStore.setState({ attentionBySession: { [sessionId]: {
      sessionId, sessionEpoch: 5, sessionRevision: 12, attentionId: "question", kind, detail: null,
      uiState: "waiting", stateSince: 1, occurrenceOrder: 1,
    } } });
    await handleSocketCommand("pane.send_text", { sessionId, text: "2", expectedAttentionId: "question",
      expectedSessionEpoch: 5, expectedSessionRevision: 12, expectedInputRevision: 8 });
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledExactlyOnceWith(sessionId, "2", "question", 5, 12, 8);
    useSessionAttentionStore.setState({ attentionBySession: {} });
    rows = ["› " + image, "────"];
    await expect(handleSocketCommand("pane.send_text", { sessionId, text: "next" })).resolves
      .toMatchObject({ reason: "codex_draft_remaining", enterWritten: false });
    expect(writes()).toEqual([image]);
  });

  it("blocks a second message and a bare Enter until a failed image draft has been cleared", async () => {
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    // A PTY write advances the revision even before Codex echoes it.
    let inputRevision = 7;
    messageMocks.preparePaneMessage.mockImplementation(async () => ({
      guard: { sessionId, sessionEpoch: 5, sessionRevision: 11, attentionId: null, inputRevision, agentMessage: true },
    }));
    ipcMocks.getSessionInputRevision.mockImplementation(async () => inputRevision);
    ipcMocks.writeToSession.mockImplementation(async () => { inputRevision++; });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "look" + newline + image, enter: true });
    await vi.dynamicImportSettled();
    rows = ["› look", "────"];
    await vi.advanceTimersByTimeAsync(600);
    expect(writes()).toEqual(["look", image]);
    rows = ["› look", image, "────"];
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ sent: false, reason: "codex_image_failed",
      textWritten: true, enterWritten: false, restoreDraft: true });
    for (const text of ["next", ""]) {
      await expect(handleSocketCommand("pane.send_text", { sessionId, text, enter: true })).resolves
        .toMatchObject({ sent: false, reason: "codex_draft_remaining", enterWritten: false });
    }
    expect(writes()).toEqual(["look", image]);
    inputRevision++; // The user clears the editor.
    rows = ["› Ask Codex", "────"];
    await handleSocketCommand("pane.send_text", { sessionId, text: "next" });
    expect(writes()).toEqual(["look", image, "next"]);
  });

  const lastWords = "最後に、ここまでの集計をもとに件数と金額を確認して、結果を表にまとめてから項目ごとに示してください。";
  const paragraph = ["長い説明".repeat(160), "› 引用の例", "───", "[Pasted Content 5 chars]", "次の指示".repeat(160), lastWords].join(newline);
  it.each(["path", "image"])("waits for a complete, quiet multiline ending (%s)", async mode => {
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: paragraph + newline + image, enter: true });
    await vi.dynamicImportSettled();
    rows = ["› 次の指示", lastWords.slice(0, -1), "─────"];
    await vi.advanceTimersByTimeAsync(2_000);
    expect(writes()).toEqual([paragraph]);
    rows = mode === "image" ? ["途中から見える説明", lastWords, "─────", "? for shortcuts"]
      : ["› 次の指示", lastWords.slice(0, 31), "  " + lastWords.slice(31), "─────"];
    await vi.advanceTimersByTimeAsync(600);
    expect(writes()).toEqual([paragraph, image]);
    rows = mode === "image" ? [lastWords, "[Image #1]", "─────", "? for shortcuts"]
      : ["› 次の指示", lastWords, image, "─────"];
    ipcMocks.getSessionInputRevision.mockResolvedValue(9);
    await flushSendTimers();
    if (mode === "path") {
      await expect(pending).resolves.toMatchObject({ sent: false, reason: "codex_image_failed", restoreDraft: true });
      expect(writes()).toEqual([paragraph, image]);
      rows = ["› Ask Codex", "────"];
      await handleSocketCommand("pane.send_text", { sessionId, text: "next" });
    } else {
      await expect(pending).resolves.toMatchObject({ enterWritten: true });
      expect(writes()).toEqual([paragraph, image, "\r"]);
    }
  });

  it.each([
    ["wrapped", paragraph, ["› 前の説明", "› 引用の例", "───", "[Pasted Content 5 chars]", lastWords.slice(0, 31), "   " + lastWords.slice(31)]],
    ["clipped", paragraph, ["途中から見える説明", lastWords]],
  ] as const)("waits for a complete, quiet multiline ending (%s)", async (_, text, tail) => {
    let rows = ["› Ask Codex"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await vi.dynamicImportSettled();
    rows = ["› 最初の説明", "› 引用の例", "───", "[Pasted Content 5 chars]", "─────"];
    await vi.advanceTimersByTimeAsync(1_200);
    expect(writes()).toEqual([text]);
    rows = ["› 次の指示", lastWords.slice(0, -1), "─────"];
    await vi.advanceTimersByTimeAsync(900);
    expect(writes()).toEqual([text]);
    rows = [...tail, "─────", "? for shortcuts"];
    await vi.advanceTimersByTimeAsync(399);
    expect(writes()).toEqual([text]);
    await vi.advanceTimersByTimeAsync(201);
    expect(writes()).toEqual([text, "\r"]);
    await flushSendTimers();
    await pending;
    expect(writes()).toEqual([text, "\r"]);
  });

  it("accounts for trimmed line breaks before a counted final paste", async () => {
    const text = "見出し" + newline + "  本文" + "あ".repeat(1200);
    let rows = ["› Ask Codex"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await vi.dynamicImportSettled();
    rows = ["› 見出し", "本文[Pasted Content 1199 chars]", "─────"];
    await vi.advanceTimersByTimeAsync(1_200);
    expect(writes()).toEqual([text]);
    rows = ["› 見出し", "別文[Pasted Content 1200 chars]", "─────"];
    await vi.advanceTimersByTimeAsync(800);
    expect(writes()).toEqual([text]);
    rows = ["› 見出し", "本文[Pasted Content 1200 chars]", "─────"];
    await vi.advanceTimersByTimeAsync(600);
    expect(writes()).toEqual([text, "\r"]);
    await flushSendTimers();
    await pending;
  });

  it("does not mistake a repeated suffix in the middle for the final line", async () => {
    const text = [lastWords, "長い指示".repeat(300), lastWords].join(newline);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await vi.dynamicImportSettled();
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["› " + lastWords, "─────"]);
    await vi.advanceTimersByTimeAsync(8_500);
    expect(writes()).toEqual([text]);
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["› " + text.split(newline).join(""), "─────"]);
    await vi.advanceTimersByTimeAsync(600);
    expect(writes()).toEqual([text, "\r"]);
    await flushSendTimers();
    await pending;
  });

  it("submits a long message that ends in a repeated passage once the editor rests on its end", async () => {
    const passage = "青い空を見上げる。";
    const text = "次の文を読んで。" + passage.repeat(400);
    let rows = ["› Ask Codex"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await vi.dynamicImportSettled();
    rows = ["› 次の文を読んで。", passage.repeat(20), "─────"];
    await vi.advanceTimersByTimeAsync(3_000);
    // Codex is still reading: the same words, but not the end of the message.
    rows = ["› を見上げる。", passage.repeat(20) + "青い空", "─────"];
    await vi.advanceTimersByTimeAsync(9_000);
    expect(writes()).toEqual([text]);
    rows = ["› を見上げる。", passage.repeat(20), "─────"];
    await vi.advanceTimersByTimeAsync(1_900);
    expect(writes()).toEqual([text]);
    await vi.advanceTimersByTimeAsync(300);
    expect(writes()).toEqual([text, "\r"]);
    await flushSendTimers();
    await pending;
  });

  it("waits for the last of four slow paths even past the minimum delay", async () => {
    const paths = [1, 2, 3, 4].map(n => image.replace(".png", n + ".png"));
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: ["look", ...paths].join(newline), enter: true });
    await vi.dynamicImportSettled();
    const markers: string[] = [];
    rows = ["› look", "────"];
    await vi.advanceTimersByTimeAsync(600);
    for (const path of paths) {
      expect(writes().at(-1)).toBe(path);
      rows = ["› look", ...markers, path, "────"];
      await vi.advanceTimersByTimeAsync(2_000);
      expect(writes().at(-1)).toBe(path);
      markers.push("[Image #" + (markers.length + 1) + "]");
      rows = ["› look", ...markers, "────"];
      await vi.advanceTimersByTimeAsync(900);
    }
    await flushSendTimers();
    await pending;
    expect(writes()).toEqual(["look", ...paths, "\r"]);
  });

  it("keeps waiting when a multiline paste is still advancing at its estimated limit", async () => {
    const text = ["最初", "長い指示".repeat(300), lastWords].join(newline);
    let rows = ["› Ask Codex"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await vi.dynamicImportSettled();
    rows = ["› 最初", "─────"];
    await vi.advanceTimersByTimeAsync(7_700);
    rows = ["途中", lastWords.slice(0, -4), "─────"];
    await vi.advanceTimersByTimeAsync(900);
    expect(writes()).toEqual([text]);
    rows = ["途中", lastWords, "─────"];
    await vi.advanceTimersByTimeAsync(399);
    expect(writes()).toEqual([text]);
    await vi.advanceTimersByTimeAsync(201);
    expect(writes()).toEqual([text, "\r"]);
    await flushSendTimers();
    await pending;
  });

  it.each(["external", "composer", "staged"])("expands a table once and checks the written Codex text (%s)", async route => {
    const raw = "\titem\tvalue\na\t1\nb\t2\nc\t3\nd\t4";
    const text = route === "composer" ? buildComposerPayload({ target: "codex", text: raw }).body
      : raw.replace(/\n/g, "\r\n") + "\r\n";
    const expected = raw.replace(/\t/g, "    ").replace(/\n/g, newline);
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() =>
      ["────────", "› " + (writes().length ? expected.split(newline).join("\n") : "Ask Codex"), "────────"]);
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    if (route === "staged") {
      await handleSocketCommand("pane.send_text", { sessionId, text });
      expect(writes()).toEqual([expected]);
    }
    const pending = handleSocketCommand("pane.send_text", {
      sessionId, text: route === "staged" ? "" : text, enter: true,
    }, undefined, route === "composer" ? undefined : Date.now() + 25_000);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true, attempts: 1 });
    expect(writes()).toEqual([expected, "\r"]);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId }), expected);
  });

  it("uses the original length for the fallback even when expanded tabs cross the paste threshold", async () => {
    const text = "a\t".repeat(200) + "b";
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1_202);
    expect(writes()).toEqual([text.replace(/\t/g, "    ")]);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes()).toEqual([text.replace(/\t/g, "    "), "\r"]);
    await flushSendTimers();
    await pending;
  });

  it.each(["claude", "claude-codex", "grok", "agy", null])("does not expand tabs after Codex switches to %s", async live => {
    usePaneMetadataStore.getState().setLiveAgent(sessionId, "codex", true, { agentSessionId: "used", startedAt: 1000, turnStartedAt: 1500 });
    usePaneMetadataStore.getState().setLiveAgent(sessionId, live, true);
    const text = "a\tb\t\tc";
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await flushSendTimers();
    await pending;
    expect(writes()).toEqual([text, "\r"]);
  });

  it.each([["socket", 7_499, 20], ["peer", 5_833, 20], ["socket", 7_499, 490], ["peer", 5_833, 490]] as const)(
    "reports the last sendable character before Codex input encoding (%s, %i chars, %i ms)", async (route, limit, prepareMs) => {
      const send = (text: string) => {
        const receivedAt = Date.now();
        const context = { command: "pane.send_text", receivedAt, deadline: receivedAt + 25_000 };
        return handleSocketCommand("pane.send_text", { sessionId, text, enter: true }, route === "peer"
          ? { context, expiresAt: receivedAt + 20_000 } : undefined, context.deadline);
      };
      const text = "😀\t" + (route === "peer" ? newline : "\r\n") + "文".repeat(limit - 3);
      await expect(send(text + "字")).resolves.toMatchObject({
        sent: false, reason: "text_too_long", textWritten: false, enterWritten: false, maxChars: limit,
        message: expect.stringContaining(limit.toLocaleString("ja-JP")),
      });
      expect(writes()).toEqual([]);
      terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() =>
        ["› " + (writes()[0] ?? "Ask Codex"), "────"]);
      const prepare = messageMocks.preparePaneMessage.getMockImplementation()!;
      messageMocks.preparePaneMessage.mockImplementationOnce(async (...args) => {
        await new Promise(resolve => setTimeout(resolve, prepareMs));
        return prepare(...args);
      });
      messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
      const pending = send(text);
      await vi.dynamicImportSettled();
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ confirmed: true });
      expect(writes()).toEqual(["😀    " + newline + "文".repeat(limit - 3), "\r"]);
    },
  );

  it("does not submit a paste after the guard stopped waiting, even with time left on the socket", async () => {
    const text = "x".repeat(3_000);
    await handleSocketCommand("pane.send_text", { sessionId, text });
    const now = Date.now();
    const pending = handleSocketCommand("pane.send_text", {
      sessionId, text: "", key: "enter", guardDeadlineMs: now + 750,
    }, undefined, now + 25_000);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(750);
    await expect(pending).resolves.toMatchObject({ reason: "still_pasting", enterWritten: false });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(writes()).toEqual([text]);
  });

  it.each(["socket", "peer"])("keeps a long paste fenced after the %s Enter deadline", async route => {
    const text = "文".repeat(12_000);
    await handleSocketCommand("pane.send_text", { sessionId, text });
    const guard = messageMocks.writePaneMessage.mock.calls[0][0];
    const receivedAt = Date.now();
    const context = { command: "pane.send_text", receivedAt, deadline: receivedAt + 25_000 };
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter" }, route === "peer"
      ? { context, expiresAt: receivedAt + 20_000 } : undefined, context.deadline);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(route === "peer" ? 19_999 : 24_999);
    await expect(pending).resolves.toMatchObject({
      sent: false, reason: "still_pasting", textWritten: false, enterWritten: false,
      message: expect.stringContaining("時間切れ"),
    });
    await vi.advanceTimersByTimeAsync(17_000);
    expect(writes()).toEqual([text]);
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const retry = handleSocketCommand("pane.send_text", { sessionId, text: "", enter: true });
    await flushSendTimers();
    await expect(retry).resolves.toMatchObject({ confirmed: true });
    expect(messageMocks.writePaneMessage).toHaveBeenLastCalledWith({ ...guard, strictRevision: false }, "\r", true);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.anything(), text);
    expect(writes()).toEqual([text, "\r"]);
  });

  it("does not offer another Enter if its native write is still in flight", async () => {
    await handleSocketCommand("pane.send_text", { sessionId, text: "first" });
    messageMocks.writePaneMessage.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 30_000));
      return { sent: true };
    });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", enter: true }, undefined, Date.now() + 25_000);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(24_999);
    await expect(pending).resolves.toMatchObject({
      reason: "write_unconfirmed", enterWritten: null, writeMayHaveOccurred: true,
    });
    await flushSendTimers();
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual(["first", "\r"]);
  });

  it("retains the body when a combined send runs out of time before Enter", async () => {
    const text = "first";
    let rows = ["› Ask Codex", "────"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true }, undefined, Date.now() + 25_000);
    await vi.dynamicImportSettled();
    rows = ["› fir", "────"];
    await vi.advanceTimersByTimeAsync(25_000);
    await expect(pending).resolves.toMatchObject({ reason: "send_deadline", textWritten: true, enterWritten: false });
    expect(writes()).toEqual([text]);
    rows = ["› first", "────"];
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    const retry = handleSocketCommand("pane.send_text", { sessionId, text: "", enter: true });
    await flushSendTimers();
    await expect(retry).resolves.toMatchObject({ confirmed: true });
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.anything(), text);
    expect(writes()).toEqual([text, "\r"]);
  });

  it("does not begin a long paste that cannot meet the peer deadline", async () => {
    const text = "a".repeat(20_000);
    const receivedAt = Date.now();
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true }, {
      context: { command: "pane.send_text", receivedAt, deadline: receivedAt + 25_000 }, expiresAt: receivedAt + 20_000,
    });
    await vi.dynamicImportSettled();
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false,
      reason: "text_too_long", message: expect.stringContaining("文が長い") });
    expect(writes()).toEqual([]);
  });

  it.each(["短い文", "a".repeat(4_000)])("blames the time, not the length, when an earlier wait used it up (%#)", async text => {
    const receivedAt = Date.now() - 14_000;
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true }, {
      context: { command: "pane.send_text", receivedAt, deadline: receivedAt + 25_000 }, expiresAt: receivedAt + 20_000,
    });
    await vi.dynamicImportSettled();
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false, reason: "send_deadline" });
    expect(writes()).toEqual([]);
  });
});

describe("pane.send_text confirmed enter", () => {
  it("keeps the composer's erase-only adoption on the raw editing path", async () => {
    await expect(handleSocketCommand("pane.send_text", { sessionId, text: "\u007f\u007f" })).resolves.toMatchObject({ unverified: true });
    expect(messageMocks.preparePaneMessage).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSession).toHaveBeenCalledExactlyOnceWith(sessionId, "\u007f\u007f");
  });
  it.each([true, false])("keeps the native receipt across text-only then Enter (enter flag=%s)", async (flag) => {
    const ws = workspace(); ws.panes[0].tabs[0].agentKind = "codex";
    mountRunningWorkspace(ws);
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["spinner"]);
    await handleSocketCommand("pane.send_text", { sessionId, text: "日本語\n次の行" });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", ...(flag ? { enter: true } : { key: "enter" }) });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: false, enterWritten: true, outcome: "unknown" });
    expect(messageMocks.preparePaneMessage).toHaveBeenCalledOnce();
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId }), "日本語\x1b[13;2u次の行");
    expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "日本語\x1b[13;2u次の行"], [sessionId, "\r"]]);
  });

  it("checks the clicked conversation after waiting behind another send", async () => {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = "claude";
    mountRunningWorkspace(ws);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let conversation = "A";
    messageMocks.preparePaneMessage.mockImplementation(async () => ({ guard: {
      sessionId, agentMessage: true, agentSessionId: conversation, agentKind: "claude", inputRevision: 7,
    } }));
    messageMocks.writePaneMessage.mockImplementationOnce(async () => { await wait; return { sent: true }; });
    const first = handleSocketCommand("pane.send_text", { sessionId, text: "first" });
    await vi.dynamicImportSettled();
    const next = handleSocketCommand("pane.send_text", { sessionId, text: "for A", enter: true,
      expectedAgentKind: "claude", expectedAgentSessionId: "A" });
    await vi.dynamicImportSettled();
    expect(messageMocks.preparePaneMessage).toHaveBeenCalledOnce();
    conversation = "B";
    release();
    await first;
    await expect(next).resolves.toMatchObject({ sent: false, reason: "target_changed", textWritten: false, enterWritten: false,
      message: expect.stringContaining("対象の状態が変わったため送信を止めました") });
    expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual(["first"]);
  });

  it.each([
    ["dashboard", "B", "target_changed"],
    ["external", "B", "target_changed"],
    ["external", null, "target_changed"],
    ["dashboard", "A", "pending_prompt"],
    ["external", "A", "pending_prompt"],
    ["unpinned", "B", "pending_prompt"],
  ] as const)("checks the %s destination before reporting a pending question (%s)", async (route, actual, reason) => {
    messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: null, reason: "pending_prompt" });
    if (route !== "unpinned") ipcMocks.readAgentSessionMappings.mockResolvedValueOnce(actual ? {
      [sessionId]: { agent_kind: "claude", session_id: actual },
    } : {});
    const pin = route === "dashboard" ? { expectedAgentKind: "claude", expectedAgentSessionId: "A" }
      : route === "external" ? { expected_agent_session_id: "A" } : {};
    const outcome = await handleSocketCommand("pane.send_text", { sessionId, text: "for A", enter: true, ...pin });
    expect(outcome).toMatchObject({ sent: false, reason, textWritten: false, enterWritten: false });
    if (reason === "target_changed") {
      expect(outcome).toMatchObject({ message: expect.stringContaining("対象の状態が変わったため送信を止めました") });
    }
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it("rejects a changed tab conversation at the writer before text or Enter", async () => {
    messageMocks.preparePaneMessage.mockResolvedValueOnce({
      guard: { sessionId, agentKind: "claude", agentSessionId: "B" }, reason: null,
    });
    const pending = handleSocketCommand("pane.send_text", {
      sessionId, text: "for A", enter: true, expectedAgentKind: "claude", expectedAgentSessionId: "A",
    });
    await vi.dynamicImportSettled();
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ sent: false, reason: "target_changed", textWritten: false, enterWritten: false });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
  });

  it("does not retry an unbound message into an unidentified agent", async () => {
    messageMocks.preparePaneMessage.mockResolvedValueOnce({
      guard: { sessionId, agentMessage: true, agentKind: null, agentSessionId: null }, reason: null,
    });
    const pending = handleSocketCommand("pane.send_text", {
      sessionId, text: "unbound", enter: true, expectedAgentKind: null, expectedAgentSessionId: null,
    });
    await vi.dynamicImportSettled();
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ sent: false, reason: "target_changed", textWritten: false });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
  });

  it("blocks text-only before bytes when the agent is asking, without stealing answer keys", async () => {
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: null, reason: "pending_prompt" });
    await expect(handleSocketCommand("pane.send_text", { sessionId, text: "本文" }))
      .resolves.toMatchObject({ sent: false, textWritten: false, reason: "pending_prompt" });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
    terminalBufferMocks.getTerminalBufferLines.mockReturnValueOnce(["choice"]).mockReturnValue(["selected"]);
    const arrow = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "down" });
    await flushSendTimers(); await expect(arrow).resolves.toMatchObject({ confirmed: true });
    expect(ipcMocks.writeToSession).toHaveBeenCalledWith(sessionId, "\u001b[B");
  });

  it("reports text already written if the target disappears before Enter", async () => {
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["echo"]);
    messageMocks.writePaneMessage.mockImplementationOnce(async () => {
      useWorkspaceListStore.setState({ workspaces: [] }); return { sent: true, reason: null };
    });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "本文", enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ reason: "target_changed", textWritten: true, enterWritten: false });
    expect(messageMocks.writePaneMessage).toHaveBeenCalledOnce();
  });

  it.each(["claude", "codex", "claude-codex"])("does not confirm %s from a spinner or dismissed modal", async (kind) => {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = kind as "claude" | "codex" | "claude-codex";
    mountRunningWorkspace(ws);
    terminalBufferMocks.getTerminalBufferLines.mockReturnValueOnce(["prompt"])
      .mockReturnValueOnce(["typed"] ).mockReturnValueOnce(["typed"]).mockReturnValue(["spinner changed"]);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "same instruction", enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: false, enterWritten: true, outcome: "unknown" });
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalled();
    expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "same instruction"], [sessionId, "\r"]]);
  });

  it("confirms an agent input from native acceptance evidence with an unreadable screen", async () => {
    const ws = workspace(); ws.panes[0].tabs[0].agentKind = "codex";
    mountRunningWorkspace(ws);
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => { throw new Error("unreadable"); });
    messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true, matchedEventId: "new-user-event" });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "accepted", enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true, attempts: 1 });
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId }), "accepted");
  });

  it("blocks an ordinary message before text when expectations were omitted", async () => {
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: null, reason: "pending_prompt" });
    await expect(handleSocketCommand("pane.send_text", { sessionId, text: "do not answer", enter: true }))
      .resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false, reason: "pending_prompt",
        message: "タブを開いて、端末で質問や許可の依頼に答えてください。" });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it.each([
    ["codex", "approval", "タブを開いて、端末で許可するかどうかを選んでください。"],
    ["codex", "input", "質問には、タブの端末かダッシュボードの質問カードで答えてください。"],
    ["grok", "approval", "タブを開いて、端末で許可するかどうかを選んでください。"],
    // No card can answer these two.
    ["grok", "input", "タブを開いて、端末で質問や許可の依頼に答えてください。"],
    ["antigravity", "input", "タブを開いて、端末で質問や許可の依頼に答えてください。"],
  ] as const)("points a message for %s to where its pending %s is answered", async (kind, ask, message) => {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = kind;
    mountRunningWorkspace(ws);
    useSessionAttentionStore.setState({ seatBySession: { [sessionId]: sampleSeat("needs_answer", {
      ask: { kind: ask, since: 1, count: 1, blocking: true },
    }) } });
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: null, reason: "pending_prompt" });
    await expect(handleSocketCommand("pane.send_text", { sessionId, text: "do not answer", enter: true }))
      .resolves.toMatchObject({ sent: false, reason: "pending_prompt", message });
  });

  it("does not submit or retype when a question arrives after text", async () => {
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["echo"]);
    messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: true, reason: null })
      .mockResolvedValueOnce({ sent: false, reason: "pending_prompt" });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "draft", enter: true });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ reason: "pending_prompt", textWritten: true, enterWritten: false });
    expect(messageMocks.writePaneMessage.mock.calls.map(([, data, submit]) => [data, submit]))
      .toEqual([["draft", false], ["\r", true]]);
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it("rejects a declared tab before any write or buffer read", async () => {
    const state = useWorkspaceListStore.getState();
    const declaredWorkspace = state.workspaces[0];
    declaredWorkspace.panes[0].tabs[0].lifecycle = "declared";
    useWorkspaceListStore.setState({ workspaces: [declaredWorkspace] });

    await expect(handleSocketCommand("pane.send_text", {
      sessionId,
      text: "do not send",
      enter: true,
    })).rejects.toThrow("pane.send_text cannot target a declared tab");
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    expect(terminalBufferMocks.hasTerminalBuffer).not.toHaveBeenCalled();
    expect(terminalBufferMocks.hasMountedTerminal).not.toHaveBeenCalled();
    expect(terminalBufferMocks.getTerminalBufferLines).not.toHaveBeenCalled();
  }, 120_000);

  it("separates the observed bytes:995 Japanese payload and confirms screen advance", async () => {
    vi.useRealTimers();
    const text = observed995JapaneseText;
    expect(text.length).toBe(994);
    expect(new TextEncoder().encode(text).byteLength).toBe(2_982);
    expect(new TextEncoder().encode(text + "\r").byteLength).toBe(2_983);
    terminalBufferMocks.getTerminalBufferLines
      .mockReturnValueOnce(["ready"])
      .mockReturnValueOnce([`ready ${text}`])
      .mockReturnValueOnce([`ready ${text}`])
      .mockReturnValueOnce(["working"]);

    await expect(
      handleSocketCommand("pane.send_text", { sessionId, text, enter: true }),
    ).resolves.toEqual({
      sessionId,
      bytes: 995,
      ok: true,
      confirmed: true,
      attempts: 1,
    });
    expect(ipcMocks.writeToSession.mock.calls).toEqual([
      [sessionId, text],
      [sessionId, "\r"],
    ]);
  });

  it("returns a structured failure for the observed bytes:995 case when submit is unconfirmed", async () => {
    const text = observed995JapaneseText;
    terminalBufferMocks.getTerminalBufferLines
      .mockReturnValueOnce(["ready"])
      .mockReturnValueOnce([`ready ${text}`])
      .mockReturnValue([`ready ${text}`]);

    const pending = handleSocketCommand("pane.send_text", {
      sessionId,
      text,
      enter: true,
    });
    await flushSendTimers();

    await expect(pending).resolves.toEqual({
      sessionId,
      bytes: 995,
      ok: false,
      confirmed: false,
      attempts: 1,
      enterWritten: true,
      outcome: "unknown",
      reason: "submit_unconfirmed",
    });
    expect(ipcMocks.writeToSession.mock.calls).toEqual([
      [sessionId, text],
      [sessionId, "\r"],
    ]);
  });

  it("confirms a short payload after one separate Enter", async () => {
    terminalBufferMocks.getTerminalBufferLines
      .mockReturnValueOnce(["ready"])
      .mockReturnValueOnce(["ready short"])
      .mockReturnValueOnce(["ready short"])
      .mockReturnValueOnce(["working"]);

    const pending = handleSocketCommand("pane.send_text", {
      sessionId,
      text: "short",
      enter: true,
    });
    await flushSendTimers();

    await expect(pending).resolves.toMatchObject({
      sessionId,
      ok: true,
      confirmed: true,
      attempts: 1,
    });
    expect(ipcMocks.writeToSession.mock.calls).toEqual([
      [sessionId, "short"],
      [sessionId, "\r"],
    ]);
  });

  it("sends only Enter for an empty payload and confirms it", async () => {
    terminalBufferMocks.getTerminalBufferLines
      .mockReturnValueOnce(["ready"])
      .mockReturnValueOnce(["next prompt"]);

    const pending = handleSocketCommand("pane.send_text", {
      sessionId,
      text: "",
      enter: true,
    });
    await flushSendTimers();

    await expect(pending).resolves.toEqual({
      sessionId,
      bytes: 1,
      ok: true,
      confirmed: true,
      attempts: 1,
    });
    expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "\r"]]);
  });

  it("types into a new shell only after its first prompt", async () => {
    // Git Bash can run the Enter first when both are typed ahead.
    let rows: string[] = [];
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => rows);
    const written = () => ipcMocks.writeToSession.mock.calls.map(([, data]) => data);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "echo ready", enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(written()).toEqual([]);

    rows = ["user@pc MINGW64 ~", "$"];
    await vi.advanceTimersByTimeAsync(50);
    expect(written()).toEqual(["echo ready"]);

    rows = ["user@pc MINGW64 ~", "$ echo ready"];
    await vi.advanceTimersByTimeAsync(150);
    expect(written()).toEqual(["echo ready", "\r"]);

    rows = ["user@pc MINGW64 ~", "$ echo ready", "ready", "user@pc MINGW64 ~", "$"];
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ ok: true, confirmed: true });
  });

  it("waits for the first prompt before text sent on its own, and only once per terminal", async ({ onTestFinished }) => {
    const owner = Symbol("test window");
    replacePtyReadOwners(owner, new Set([sessionId]));
    onTestFinished(() => replacePtyReadOwners(owner, new Set()));
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => []);
    const written = () => ipcMocks.writeToSession.mock.calls.map(([, data]) => data);
    const first = handleSocketCommand("pane.send_text", { sessionId, text: "one" });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(written()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_050);
    expect(written()).toEqual(["one"]);
    await first;

    // The program shows nothing. The next send must not wait for a prompt again.
    const second = handleSocketCommand("pane.send_text", { sessionId, text: "two" });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(50);
    expect(written()).toEqual(["one", "two"]);
    await second;
  });

  it("does not retry Enter when the first press is unconfirmed", async () => {
    let snapshotReads = 0;
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => {
      snapshotReads += 1;
      if (snapshotReads === 1) return ["ready"];
      const enterWrites = ipcMocks.writeToSession.mock.calls.filter(
        ([, data]) => data === "\r",
      ).length;
      return enterWrites >= 2 ? ["advanced"] : ["ready retry"];
    });

    const pending = handleSocketCommand("pane.send_text", {
      sessionId,
      text: "retry",
      enter: true,
    });
    await flushSendTimers();

    await expect(pending).resolves.toMatchObject({
      ok: false,
      confirmed: false,
      attempts: 1,
      enterWritten: true,
      outcome: "unknown",
    });
    expect(ipcMocks.writeToSession.mock.calls).toEqual([
      [sessionId, "retry"],
      [sessionId, "\r"],
    ]);
  });

  it("returns verification_unavailable instead of claiming success without a buffer", async () => {
    terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => {
      throw new Error("buffer unavailable");
    });

    const pending = handleSocketCommand("pane.send_text", {
      sessionId,
      text: "short",
      enter: true,
    });
    await flushSendTimers();

    await expect(pending).resolves.toMatchObject({
      ok: false,
      confirmed: false,
      attempts: 1,
      enterWritten: true,
      outcome: "unknown",
      reason: "verification_unavailable",
    });
    expect(ipcMocks.writeToSession.mock.calls).toEqual([
      [sessionId, "short"],
      [sessionId, "\r"],
    ]);
  });

  it("bounds a stalled unmounted snapshot and reports why confirmation is unavailable", async () => {
    terminalBufferMocks.hasMountedTerminal.mockReturnValue(false);
    terminalBufferMocks.hasTerminalBuffer.mockReturnValue(false);
    ipcMocks.getSessionScrollback.mockImplementation(() => new Promise(() => {}));

    const pending = handleSocketCommand("pane.send_text", {
      sessionId,
      text: "short",
      enter: true,
    });
    await flushSendTimers();

    await expect(pending).resolves.toMatchObject({
      ok: false,
      confirmed: false,
      attempts: 1,
      reason: "target_unmounted",
    });
    expect(ipcMocks.writeToSession.mock.calls).toEqual([
      [sessionId, "short"],
      [sessionId, "\r"],
    ]);
  });

  it("uses backend scrollback instead of a cached xterm for unmounted confirmation", async () => {
    terminalBufferMocks.hasMountedTerminal.mockReturnValue(false);
    terminalBufferMocks.hasTerminalBuffer.mockReturnValue(true);
    const before = { data: new Uint8Array([1]), startOffset: 0, endOffset: 1 };
    const after = { data: new Uint8Array([2]), startOffset: 0, endOffset: 1 };
    ipcMocks.getSessionScrollback
      .mockResolvedValueOnce(before)
      .mockResolvedValue(after);
    headlessBufferMocks.getHeadlessBufferLines.mockImplementation((
      _targetSessionId: string,
      snapshot: { data: Uint8Array },
    ) => snapshot.data[0] === 1 ? ["before"] : ["after"]);

    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "down" });
    await flushSendTimers();

    await expect(pending).resolves.toMatchObject({
      sessionId,
      ok: true,
      confirmed: true,
      attempts: 1,
    });
    expect(terminalBufferMocks.getTerminalBufferLines).not.toHaveBeenCalled();
    expect(terminalBufferMocks.hasTerminalBuffer).not.toHaveBeenCalled();
    expect(ipcMocks.getSessionScrollback).toHaveBeenCalledTimes(2);
    // The fourth argument is the renderer's cached geometry (none for an unmounted session).
    expect(headlessBufferMocks.getHeadlessBufferLines).toHaveBeenCalledWith(sessionId, before, 24, undefined);
    expect(headlessBufferMocks.getHeadlessBufferLines).toHaveBeenCalledWith(sessionId, after, 24, undefined);
  });

  it("sends an empty follow-up Enter only once when verification disappears", async () => {
    terminalBufferMocks.getTerminalBufferLines
      .mockReturnValueOnce(["ready"])
      .mockReturnValueOnce(["ready"])
      .mockImplementation(() => {
        throw new Error("buffer unavailable");
      });

    const pending = handleSocketCommand("pane.send_text", {
      sessionId,
      text: "",
      enter: true,
    });
    await flushSendTimers();

    await expect(pending).resolves.toEqual({
      sessionId,
      bytes: 1,
      ok: false,
      confirmed: false,
      attempts: 1,
      enterWritten: true,
      outcome: "unknown",
      reason: "verification_unavailable",
    });
    expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "\r"]]);
  });

  it("stops after text write failure without sending Enter", async () => {
    ipcMocks.writeToSession.mockRejectedValueOnce(new Error("text write failed"));
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["ready"]);

    await expect(
      handleSocketCommand("pane.send_text", { sessionId, text: "short", enter: true }),
    ).resolves.toMatchObject({ confirmed: false, outcome: "unknown", reason: "write_unconfirmed", writeMayHaveOccurred: true });
    expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "short"]]);
  });

  it("surfaces Enter write failure without retrying or resending text", async () => {
    ipcMocks.writeToSession.mockRejectedValueOnce(new Error("enter write failed"));
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["ready"]);

    await expect(
      handleSocketCommand("pane.send_text", { sessionId, text: "", enter: true }),
    ).rejects.toThrow("enter write failed");
    expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "\r"]]);
  });

  it("rejects a non-boolean enter value instead of silently skipping confirmation", async () => {
    await expect(
      handleSocketCommand("pane.send_text", { sessionId, text: "short", enter: "true" }),
    ).rejects.toThrow("pane.send_text enter must be a boolean");
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it("serializes concurrent sends to the same session", async () => {
    await handleSocketCommand("pane.send_text", {
      sessionId,
      text: "warmup",
      enter: false,
    });
    ipcMocks.writeToSession.mockClear();

    let releaseFirstWrite!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    ipcMocks.writeToSession
      .mockImplementationOnce(() => firstWrite)
      .mockResolvedValue(undefined);

    const first = handleSocketCommand("pane.send_text", {
      sessionId,
      text: "first",
      enter: false,
    });
    const second = handleSocketCommand("pane.send_text", {
      sessionId,
      text: "second",
      enter: false,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "first"]]);
    releaseFirstWrite();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { sessionId, queuedBytes: 5, unverified: true, note: "no delivery verification; use --enter or --key to get confirmation" },
      { sessionId, queuedBytes: 6, unverified: true, note: "no delivery verification; use --enter or --key to get confirmation" },
    ]);
    expect(ipcMocks.writeToSession.mock.calls).toEqual([
      [sessionId, "first"],
      [sessionId, "second"],
    ]);
  });

  it("labels a one-write result as unverified when Enter was not requested", async () => {
    await expect(
      handleSocketCommand("pane.send_text", { sessionId, text: "typed only", enter: false }),
    ).resolves.toEqual({
      sessionId,
      queuedBytes: 10,
      unverified: true,
      note: "no delivery verification; use --enter or --key to get confirmation",
    });
    expect(ipcMocks.writeToSession).toHaveBeenCalledOnce();
    expect(ipcMocks.writeToSession).toHaveBeenCalledWith(sessionId, "typed only");
    // Only to see that the shell has shown its prompt.
    expect(terminalBufferMocks.getTerminalBufferLines).toHaveBeenCalledOnce();
  });

  it("writes an arrow key once and confirms its screen effect without appending Enter", async () => {
    terminalBufferMocks.getTerminalBufferLines
      .mockReturnValueOnce(["ready"])
      .mockReturnValueOnce(["history command"]);

    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "up" });
    await flushSendTimers();

    await expect(pending).resolves.toMatchObject({
      sessionId,
      ok: true,
      confirmed: true,
      attempts: 1,
    });
    expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "\x1b[A"]]);
  });

  it.each([
    ["enter", "\r"], ["esc", "\x1b"], ["tab", "\t"], ["up", "\x1b[A"],
    ["down", "\x1b[B"], ["left", "\x1b[D"], ["right", "\x1b[C"],
    ["ctrl-c", "\x03"], ["space", " "], ["backspace", "\x7f"],
  ])("maps key %s to its terminal byte sequence", async (key, expected) => {
    terminalBufferMocks.getTerminalBufferLines
      .mockReturnValueOnce(["ready"])
      .mockReturnValueOnce(["changed"]);

    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key });
    await flushSendTimers();

    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(ipcMocks.writeToSession).toHaveBeenCalledWith(sessionId, expected);
  });
});

describe("pane.send_text optimistic lock from the frontend", () => {
  function seedAttention(attentionId: string | null, sessionRevision: number) {
    useSessionAttentionStore.setState({
      attentionBySession: {
        [sessionId]: {
          sessionId,
          sessionEpoch: 5,
          attentionId,
          kind: attentionId ? "input" : "none",
          detail: null,
          sessionRevision,
          uiState: "waiting",
          stateSince: 1,
          occurrenceOrder: 1,
        },
      },
    });
  }

  it("uses the caller's input revision for Codex text with Tab when the observation fails", async () => {
    seedAttention(null, 11);
    usePaneMetadataStore.getState().setLiveAgent(sessionId, "codex", true);
    messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: null, reason: "observation_unavailable" });
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockReturnValue(["› 前半", "tab to queue message"]);
    const pending = handleSocketCommand("pane.send_text", {
      sessionId, text: "後半", key: "tab",
      expectedAttentionId: null, expectedSessionEpoch: 5, expectedSessionRevision: 11, expectedInputRevision: 7,
    });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ reason: "terminal_draft", textWritten: false });
    expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
  });

  it.each(["changed", "missing", "same"])("checks the archive again before writing a question key (%s)", async binding => {
    seedAttention("attention-a", 11);
    ipcMocks.readAgentSessionMappings.mockResolvedValue(binding === "missing" ? {} : {
      [sessionId]: { agent_kind: "claude", session_id: binding === "same" ? "A" : "B" },
    });
    const result = await handleSocketCommand("pane.send_text", {
      sessionId, text: "2", expectedAgentKind: "claude", expectedAgentSessionId: "A",
      expectedAttentionId: "attention-a", expectedSessionEpoch: 5, expectedSessionRevision: 11, expectedInputRevision: 7,
    });
    if (binding === "same") {
      expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledExactlyOnceWith(sessionId, "2", "attention-a", 5, 11, 7);
    } else {
      expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
      expect(result).toMatchObject({ sent: false, reason: "target_changed" });
    }
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["enter", false, "A"], ["up", false, "B"], ["down", false, null], ["esc", true, "B"],
    ["enter", true, "A"], ["tab", true, null], ["enter", false, "B"], ["up", true, "A"],
  ] as const)("checks a conversation number alone before %s (guarded=%s, actual=%s)", async (key, guarded, actual) => {
    seedAttention(null, 11);
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockReturnValue(["screen"]);
    ipcMocks.readAgentSessionMappings.mockResolvedValue(actual ? { [sessionId]: { agent_kind: "claude", session_id: actual } } : {});
    const lock = { expectedAttentionId: null, expectedSessionEpoch: 5, expectedSessionRevision: 11, expectedInputRevision: 7 };
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key,
      ...(guarded ? { ...lock, expected_agent_session_id: "A" } : { expectedAgentSessionId: "A" }) });
    await flushSendTimers();
    if (actual !== "A") await expect(pending).resolves.toMatchObject({ sent: false, reason: "target_changed" });
    expect(ipcMocks.writeToSession).toHaveBeenCalledTimes(!guarded && actual === "A" ? 1 : 0);
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledTimes(guarded && actual === "A" ? 1 : 0);
    expect(ipcMocks.readAgentSessionMappings).toHaveBeenCalledWith([sessionId]);
  });

  it("rechecks a pinned key after its text and fails closed on a mapping error", async () => {
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockReturnValue(["screen"]);
    ipcMocks.readAgentSessionMappings.mockResolvedValueOnce({ [sessionId]: { agent_kind: "claude", session_id: "A" } })
      .mockRejectedValueOnce(new Error("unavailable"));
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "choice", key: "tab", expectedAgentSessionId: "A" });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ sent: false, reason: "target_changed", textWritten: true });
    expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "choice"]]);
  });

  it("rejects conflicting spellings of the expected conversation before any write", async () => {
    await expect(handleSocketCommand("pane.send_text", { sessionId, text: "body",
      expected_agent_session_id: "A", expectedAgentSessionId: "B" })).rejects.toThrow("must match");
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it.each([["claude", "answer\r\nmore\r"], ["agy", "\x1b[B\x1b[B\r"]])(
    "passes the original %s answer including its submit byte", async (agent, text) => {
      seedAttention("choice", 11);
      usePaneMetadataStore.getState().setLiveAgent(sessionId, agent, true);
      terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["question"]);
      await handleSocketCommand("pane.send_text", {
        sessionId, text, expectedAttentionId: "choice", expectedSessionEpoch: 5,
        expectedSessionRevision: 11, expectedInputRevision: 7,
      });
      expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledExactlyOnceWith(sessionId, text, "choice", 5, 11, 7);
      expect(messageMocks.preparePaneMessage).not.toHaveBeenCalled();
    },
  );

  it("writes through the guarded backend when all expectations match", async () => {
    seedAttention("attention-a", 11);
    await expect(handleSocketCommand("pane.send_text", {
      sessionId,
      text: "2",
      expectedAttentionId: "attention-a",
      expectedSessionEpoch: 5,
      expectedSessionRevision: 11,
      expectedInputRevision: 7,
    })).resolves.toMatchObject({ sessionId, unverified: true });
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledOnce();
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledWith(
      sessionId,
      "2",
      "attention-a",
      5,
      11,
      7,
    );
  });

  it("writes through the guarded backend when null attention matches none", async () => {
    seedAttention(null, 11);
    await expect(handleSocketCommand("pane.send_text", {
      sessionId,
      text: "hello",
      expectedAttentionId: null,
      expectedSessionEpoch: 5,
      expectedSessionRevision: 11,
      expectedInputRevision: 7,
    })).resolves.toMatchObject({ sessionId, unverified: true });
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledWith(
      sessionId,
      "hello",
      null,
      5,
      11,
      7,
    );
  });

  it("rejects partial expectations before any write", async () => {
    seedAttention("attention-a", 11);
    await expect(handleSocketCommand("pane.send_text", {
      sessionId,
      text: "2",
      expectedAttentionId: "attention-a",
      expectedSessionEpoch: 5,
      expectedSessionRevision: 11,
    })).resolves.toEqual({
      sent: false,
      reason: "incomplete_expectations",
      current: null,
    });
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
  });

  it("rejects a mismatched expectedAttentionId before any write", async () => {
    seedAttention("attention-b", 11);
    await expect(handleSocketCommand("pane.send_text", {
      sessionId,
      text: "2",
      expectedAttentionId: "attention-a",
      expectedSessionEpoch: 5,
      expectedSessionRevision: 11,
      expectedInputRevision: 7,
    })).resolves.toMatchObject({
      sent: false,
      reason: "attention_id",
    });
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
  });

  it.each([
    ["future", 12],
    ["older", 10],
  ])("rejects a %s expectedSessionRevision before any write", async (_label, expectedSessionRevision) => {
    seedAttention("attention-a", 11);
    const pending = handleSocketCommand("pane.send_text", {
      sessionId,
      text: "2",
      expectedAttentionId: "attention-a",
      expectedSessionEpoch: 5,
      expectedSessionRevision,
      expectedInputRevision: 7,
    });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({
      sent: false,
      reason: "session_revision",
    });
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
  });

  it.each([true, false])("waits for this window to hear of the state the caller read (arrives=%s)", async arrives => {
    seedAttention("attention-before", 10);
    const pending = handleSocketCommand("pane.send_text", {
      sessionId, text: "2", expectedAttentionId: "attention-a", expectedSessionEpoch: 5,
      expectedSessionRevision: 11, expectedInputRevision: 7,
    });
    await vi.advanceTimersByTimeAsync(60);
    expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
    if (arrives) seedAttention("attention-a", 11);
    await vi.advanceTimersByTimeAsync(arrives ? 20 : 500);
    await expect(pending).resolves.toMatchObject(arrives ? { unverified: true } : { sent: false, reason: "attention_id" });
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledTimes(arrives ? 1 : 0);
  });

  it("accepts camelCase and snake_case expectation aliases on the same validated path", async () => {
    seedAttention("attention-a", 11);
    await expect(handleSocketCommand("pane.send_text", {
      session_id: sessionId,
      text: "2",
      expected_attention_id: "attention-a",
      expected_session_epoch: 5,
      expected_session_revision: 11,
      expected_input_revision: 7,
    })).resolves.toMatchObject({ unverified: true });
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledWith(
      sessionId,
      "2",
      "attention-a",
      5,
      11,
      7,
    );
  });

  it("uses the supplied input revision without re-reading it at send time", async () => {
    seedAttention("attention-a", 11);
    await expect(handleSocketCommand("pane.send_text", {
      sessionId,
      text: "2",
      expectedAttentionId: "attention-a",
      expectedSessionEpoch: 5,
      expectedSessionRevision: 11,
      expectedInputRevision: 6,
    })).resolves.toMatchObject({ unverified: true });

    expect(ipcMocks.getSessionInputRevision).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledWith(
      sessionId,
      "2",
      "attention-a",
      5,
      11,
      6,
    );
  });

  it("returns a backend lock rejection without claiming that a key was queued", async () => {
    seedAttention("attention-a", 11);
    ipcMocks.writeToSessionGuarded.mockResolvedValueOnce({
      sent: false,
      reason: "attention_id",
    });
    await expect(handleSocketCommand("pane.send_text", {
      sessionId,
      text: "2",
      expectedAttentionId: "attention-a",
      expectedSessionEpoch: 5,
      expectedSessionRevision: 11,
      expectedInputRevision: 7,
    })).resolves.toEqual({ sent: false, reason: "attention_id" });
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });
  it.each([true, false])("keeps a staged ordinary guard with a done attention ID (enter flag=%s)", async (flag) => {
    seedAttention("done-a", 11);
    useSessionAttentionStore.setState((state) => ({ attentionBySession: {
      ...state.attentionBySession, [sessionId]: { ...state.attentionBySession[sessionId]!, kind: "done", uiState: "done" },
    } }));
    const ws = workspace(); ws.panes[0].tabs[0].agentKind = "codex";
    mountRunningWorkspace(ws);
    const expectations = { expectedAttentionId: "done-a", expectedSessionEpoch: 5, expectedSessionRevision: 11 };
    await handleSocketCommand("pane.send_text", { sessionId, text: "日本語の通常本文", ...expectations, expectedInputRevision: 7 });
    const guard = messageMocks.writePaneMessage.mock.calls[0][0];
    terminalBufferMocks.getTerminalBufferLines.mockReturnValueOnce(["status panel"]).mockReturnValue(["panel closed"]);
    const pending = handleSocketCommand("pane.send_text", {
      sessionId, text: "", ...expectations, expectedInputRevision: 8, ...(flag ? { enter: true } : { key: "enter" }),
    });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: false, enterWritten: true, outcome: "unknown" });
    const submitGuard = { ...guard, strictRevision: false };
    expect(messageMocks.writePaneMessage.mock.calls).toEqual([[guard, "日本語の通常本文", false], [submitGuard, "\r", true]]);
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(submitGuard, "日本語の通常本文");
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledTimes(2);
  });

  it.each(["input", "approval"] as const)("preserves an explicit %s Enter without a staged ordinary draft", async (kind) => {
    seedAttention("question-a", 11);
    useSessionAttentionStore.setState((state) => ({ attentionBySession: {
      ...state.attentionBySession, [sessionId]: { ...state.attentionBySession[sessionId]!, kind },
    } }));
    terminalBufferMocks.getTerminalBufferLines.mockReturnValueOnce(["choice"]).mockReturnValue(["answered"]);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter",
      expectedAttentionId: "question-a", expectedSessionEpoch: 5, expectedSessionRevision: 11, expectedInputRevision: 7 });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(messageMocks.preparePaneMessage).not.toHaveBeenCalled();
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledExactlyOnceWith(sessionId, "\r", "question-a", 5, 11, 7);
  });

  it.each(["input", "approval"] as const)("does not turn an unguarded staged Enter into a new %s answer", async (kind) => {
    seedAttention("done-a", 11);
    useSessionAttentionStore.setState((state) => ({ attentionBySession: {
      ...state.attentionBySession, [sessionId]: { ...state.attentionBySession[sessionId]!, kind: "done", uiState: "done" },
    } }));
    const ws = workspace(); ws.panes[0].tabs[0].agentKind = "codex";
    mountRunningWorkspace(ws);
    await handleSocketCommand("pane.send_text", { sessionId, text: "通常の下書き",
      expectedAttentionId: "done-a", expectedSessionEpoch: 5, expectedSessionRevision: 11, expectedInputRevision: 7 });
    const guard = messageMocks.writePaneMessage.mock.calls[0][0];
    seedAttention("new-question", 12);
    useSessionAttentionStore.setState((state) => ({ attentionBySession: {
      ...state.attentionBySession, [sessionId]: { ...state.attentionBySession[sessionId]!, kind },
    } }));
    messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: false, reason: "pending_prompt" });
    terminalBufferMocks.getTerminalBufferLines.mockReturnValueOnce(["question"]).mockReturnValue(["selection changed"]);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter" });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ sent: false, textWritten: false, enterWritten: false, reason: "pending_prompt" });
    expect(messageMocks.writePaneMessage.mock.calls).toEqual([[guard, "通常の下書き", false], [{ ...guard, strictRevision: false }, "\r", true]]);
    expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledExactlyOnceWith(sessionId, "通常の下書き", "done-a", 5, 11, 7);
    expect(messageMocks.verifyPaneMessage).not.toHaveBeenCalled();
  });


  describe("ordinary message attention changes", () => {
    const text = "next message";
    const args = { sessionId, text, enter: true };
    const pin = { expectedAttentionId: null, expectedSessionEpoch: 5,
      expectedSessionRevision: 11, expectedInputRevision: 7 };
    const original = { sessionId, sessionEpoch: 5, agentKind: "codex", agentSessionId: "thread",
      agentPid: 21, agentStartedAt: 42, source: { readOffset: 3 }, agentMessage: true,
      strictRevision: false, inputRevision: 7, lastEnterRevision: 7, sessionRevision: 11, attentionId: null };
    const changed = (inputRevision = 8) => ({ ...original, attentionId: "done",
      sessionRevision: 12, inputRevision, source: { readOffset: 98 } });
    const conflict = { sent: false, reason: "attention_id" };
    const accepted = { sent: true };
    beforeEach(async () => {
      await Promise.all([
        import("../../src/stores/workspaceStore"), import("../../src/stores/recentInputStore"),
        import("../../src/components/terminal/terminalTurnMarkers"), import("../../src/components/terminal/terminalTurnModel"),
      ]);
      messageMocks.preparePaneMessage.mockReset();
      messageMocks.writePaneMessage.mockReset();
      seedAttention(null, 11);
      const ws = workspace();
      ws.panes[0].tabs[0].agentKind = "codex";
      mountRunningWorkspace(ws);
      terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["working", "────", "› Ask Codex", "────"]);
      messageMocks.preparePaneMessage.mockImplementation(async (_id, _agent, strictRevision) =>
        ({ guard: { ...original, strictRevision } }));
      messageMocks.writePaneMessage.mockResolvedValue(accepted);
      messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
    });

    it.each(["body", "enter", "staged", "twice"] as const)("continues only the refused write (%s)", async step => {
      const beforeBody = step === "body" || step === "twice";
      messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: original });
      if (beforeBody) {
        messageMocks.writePaneMessage.mockResolvedValueOnce(conflict);
        messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: changed(7) });
      }
      messageMocks.writePaneMessage.mockResolvedValueOnce(accepted);
      if (step !== "body") {
        messageMocks.writePaneMessage.mockResolvedValueOnce(conflict);
        messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: { ...changed(), attentionId: "done2" } });
      }
      if (step === "staged") await handleSocketCommand("pane.send_text", { sessionId, text });
      const result = handleSocketCommand("pane.send_text", step === "staged" ? { sessionId, text: "", key: "enter" } : args);
      await flushSendTimers();
      await expect(result).resolves.toMatchObject({ confirmed: true, attempts: 1 });
      const final = { ...original, attentionId: step === "body" ? "done" : "done2" };
      const typed = beforeBody ? { ...original, attentionId: "done" } : original;
      expect(messageMocks.writePaneMessage.mock.calls).toEqual([
        ...(beforeBody ? [[original, text, false]] : []),
        [typed, text, false],
        ...(step === "body" ? [] : [[typed, "\r", true]]),
        [final, "\r", true],
      ]);
      expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(final, text);
    });

    it.each(["sessionId", "sessionEpoch", "agentKind", "agentSessionId", "agentPid", "agentStartedAt", "inputRevision"])
    ("stops when %s changes too", async field => {
      messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: original })
        .mockResolvedValueOnce({ guard: { ...changed(), [field]: field === "inputRevision" ? 9 : null } });
      messageMocks.writePaneMessage.mockResolvedValueOnce(accepted).mockResolvedValueOnce(conflict);
      const result = handleSocketCommand("pane.send_text", args);
      await flushSendTimers();
      await expect(result).resolves.toMatchObject({ sent: false, textWritten: true, enterWritten: false });
      expect(messageMocks.preparePaneMessage).toHaveBeenCalledTimes(2);
      expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(2);
    });

    it.each(["question", "approval", "other input", "tab", "prepare error"])("stops before typing for %s", async reason => {
      messageMocks.writePaneMessage.mockResolvedValueOnce(conflict);
      messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: original }).mockImplementationOnce(async () => {
        if (reason === "prepare error") throw new Error("unavailable");
        if (reason === "tab") {
          const ws = workspace();
          ws.panes[0].tabs[0].id = "another";
          mountRunningWorkspace(ws);
          return { guard: changed(7) };
        }
        if (reason === "other input") return { guard: changed(8) };
        return { guard: null, reason: "pending_prompt" };
      });
      const result = await handleSocketCommand("pane.send_text", args);
      expect(result).toMatchObject({ sent: false, textWritten: false, enterWritten: false,
        ...(["question", "approval"].includes(reason) ? { reason: "pending_prompt" } : {}) });
      expect(messageMocks.preparePaneMessage).toHaveBeenCalledTimes(2);
      expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(1);
    });

    it("checks the owner's deadline again after preparing", async () => {
      const receivedAt = Date.now();
      messageMocks.writePaneMessage.mockResolvedValueOnce(conflict);
      messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: original }).mockImplementationOnce(async () => {
        vi.setSystemTime(receivedAt + 500);
        return { guard: changed(7) };
      });
      await expect(handleSocketCommand("pane.send_text", { sessionId, text }, {
        context: { command: "pane.send_text", receivedAt, deadline: receivedAt + 500 }, expiresAt: receivedAt + 500,
      })).resolves.toMatchObject({ sent: false, enterWritten: false });
      expect(messageMocks.preparePaneMessage).toHaveBeenCalledTimes(2);
      expect(messageMocks.writePaneMessage).toHaveBeenCalledOnce();
    });

    const targetChanged = { sent: false, reason: "target_changed" };
    it.each(["session", "pid", "both", "kind", "before body", "staged", "in stages"])(
      "continues a first send when missing identity appears (%s)", async mode => {
        const initial = { ...original, source: null,
          agentKind: mode === "kind" ? null : "codex",
          agentSessionId: mode === "pid" || mode === "kind" ? original.agentSessionId : null,
          agentPid: mode === "session" || mode === "kind" ? original.agentPid : null,
          agentStartedAt: mode === "session" || mode === "kind" ? original.agentStartedAt : null };
        const beforeBody = mode === "before body";
        const next = { ...changed(beforeBody ? 7 : 8), ...(mode === "in stages" ? { agentPid: null, agentStartedAt: null } : {}) };
        messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: initial }).mockResolvedValueOnce({ guard: next });
        if (!beforeBody) messageMocks.writePaneMessage.mockResolvedValueOnce(accepted);
        messageMocks.writePaneMessage.mockResolvedValueOnce(targetChanged);
        if (mode === "in stages") {
          messageMocks.writePaneMessage.mockResolvedValueOnce(targetChanged);
          messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: changed(8) });
        }
        if (mode === "staged") await handleSocketCommand("pane.send_text", { sessionId, text });
        const result = handleSocketCommand("pane.send_text", mode === "staged" ? { sessionId, text: "", enter: true } : args);
        await flushSendTimers();
        await expect(result).resolves.toMatchObject({ confirmed: true });
        const final = { ...original, source: null, attentionId: "done" };
        expect(messageMocks.writePaneMessage).toHaveBeenLastCalledWith(final, "\r", true);
        expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(final, text);
        expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual(
          beforeBody ? [text, text, "\r"] : mode === "in stages" ? [text, "\r", "\r", "\r"] : [text, "\r", "\r"]);
      });

    it.each([
      ["a conversation without a record", { source: null }, 456],
      ["a record fenced at the start", { source: "fence", firstRecordAfter: null }, null],
      ["a send time taken at the start", { source: null, firstRecordAfter: 123 }, 123],
    ] as const)("verifies a claude ID filled in before Enter with %s", async (_name, atStart, expected) => {
      const ws = workspace(); ws.panes[0].tabs[0].agentKind = "claude";
      mountRunningWorkspace(ws);
      const initial = { ...original, agentKind: "claude", agentSessionId: null, agentPid: null,
        agentStartedAt: null, ...atStart };
      const next = { ...changed(), agentKind: "claude", source: null, firstRecordAfter: 456 };
      messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: initial }).mockResolvedValueOnce({ guard: next });
      messageMocks.writePaneMessage.mockResolvedValueOnce(accepted)
        .mockResolvedValueOnce({ sent: false, reason: "target_changed" });
      const result = handleSocketCommand("pane.send_text", args);
      await flushSendTimers();
      await expect(result).resolves.toMatchObject({ confirmed: true });
      const final = { ...initial, attentionId: "done", agentSessionId: original.agentSessionId,
        agentPid: original.agentPid, agentStartedAt: original.agentStartedAt,
        ...(expected === null ? {} : { firstRecordAfter: expected }) };
      expect(messageMocks.writePaneMessage).toHaveBeenLastCalledWith(final, "\r", true);
      expect(messageMocks.verifyPaneMessage.mock.calls[0][0].firstRecordAfter ?? null).toBe(expected);
    });

    it.each(["agentKind", "agentPid", "agentSessionId", "agentStartedAt", "sessionEpoch", "inputRevision",
      "unchanged", "pending", "guarded", "lost identity", "already filled"])(
      "refuses target_changed on a first send with %s", async mode => {
        const initial = { ...original, agentSessionId: mode === "agentSessionId" ? "prior" : null, source: null };
        const next = mode === "unchanged" ? { ...initial, inputRevision: 8 }
          : mode === "lost identity" ? { ...changed(), agentPid: null }
          : { ...changed(), ...({ agentKind: { agentKind: "claude" }, agentPid: { agentPid: 22 },
            agentStartedAt: { agentStartedAt: 44 }, sessionEpoch: { sessionEpoch: 6 },
            inputRevision: { inputRevision: 9 } } as Record<string, object>)[mode] };
        messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: initial })
          .mockResolvedValueOnce(mode === "pending" ? { guard: null, reason: "pending_prompt" } : { guard: next });
        messageMocks.writePaneMessage.mockResolvedValueOnce(accepted).mockResolvedValueOnce(targetChanged);
        if (mode === "already filled") {
          messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: { ...changed(), agentSessionId: "different" } });
          messageMocks.writePaneMessage.mockResolvedValueOnce(targetChanged);
        }
        const result = handleSocketCommand("pane.send_text", { ...args, ...(mode === "guarded" ? pin : {}) });
        await flushSendTimers();
        await expect(result).resolves.toMatchObject({ sent: false, textWritten: true, enterWritten: false,
          reason: mode === "pending" ? "pending_prompt" : mode === "inputRevision" ? "input_revision" : "target_changed" });
        expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(mode === "already filled" ? 3 : 2);
        if (mode === "guarded") expect(messageMocks.preparePaneMessage).toHaveBeenCalledOnce();
      });

    it.each(["kind", "conversation", "combined", "different process", "different owner", "new input", "new attention"])(
      "rechecks a guarded first Codex Enter when the owner becomes known (%s)", async mode => {
        const initial = { ...original, strictRevision: true, agentKind: null, agentSessionId: null,
          agentPid: null, agentStartedAt: null, foreground: ["codex", 21], foregroundStartedAt: 42000,
          source: null, firstRecordAfter: 100 };
        const fresh = { ...initial, agentKind: "codex", sessionRevision: 12,
          ...(mode === "kind" ? {} : { agentSessionId: "thread", agentPid: 21, agentStartedAt: 42 }),
          inputRevision: mode === "new input" ? 9 : 8,
          attentionId: mode === "new attention" ? "changed" : null,
          ...(mode === "different process" ? { foregroundStartedAt: 43000 } : {}),
          ...(mode === "different owner" ? { agentPid: 22 } : {}) };
        const body = "文".repeat(667);
        const written: string[] = [];
        messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: initial }).mockResolvedValue({ guard: fresh });
        messageMocks.writePaneMessage.mockImplementation(async (receipt, data, submit) => {
          if (submit && receipt.agentKind === null) return targetChanged;
          written.push(data);
          return accepted;
        });
        terminalBufferMocks.getTerminalBufferLines.mockImplementation(() =>
          ["────", "› " + (written.length === 1 ? body : "Ask Codex"), "────"]);
        ipcMocks.getSessionInputRevision.mockResolvedValue(8);
        const combined = mode === "combined";
        if (!combined) await handleSocketCommand("pane.send_text", { sessionId, text: body, ...pin });
        const pending = handleSocketCommand("pane.send_text", combined ? { sessionId, text: body, enter: true, ...pin }
          : { sessionId, text: "", key: "enter", ...pin, expectedInputRevision: 8 });
        await flushSendTimers();
        if (combined || mode === "kind" || mode === "conversation") {
          await expect(pending).resolves.toMatchObject({ confirmed: true });
          expect(written).toEqual([body, "\r"]);
          expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({
            agentKind: "codex", agentSessionId: fresh.agentSessionId, firstRecordAfter: 100, inputRevision: 7,
          }), body);
        } else {
          await expect(pending).resolves.toMatchObject({ sent: false, enterWritten: false });
          expect(written).toEqual([body]);
        }
      },
    );

    it.each(["first identity", "different process", "stale screen"])(
      "fills missing startup details only for a new, fully checked Enter (%s)", async mode => {
        const initial = { ...original, strictRevision: true, agentSessionId: null, source: null };
        const current = { ...original, inputRevision: 8, agentPid: mode === "different process" ? 22 : 21,
          sessionRevision: mode === "stale screen" ? 12 : 11 };
        messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: initial }).mockResolvedValue({ guard: current });
        messageMocks.writePaneMessage.mockImplementation(async (guard, _data, submit) =>
          !submit || guard.agentSessionId === current.agentSessionId ? accepted : targetChanged);
        ipcMocks.getSessionInputRevision.mockResolvedValue(8);
        await handleSocketCommand("pane.send_text", { sessionId, text, ...pin });
        const submit = () => handleSocketCommand("pane.send_text", {
          sessionId, text: "", key: "enter", ...pin, expectedInputRevision: 8,
        });
        const refused = submit();
        await flushSendTimers();
        await expect(refused).resolves.toMatchObject({ reason: "target_changed", enterWritten: false });
        expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(2);
        seedAttention(null, current.sessionRevision);
        const retry = submit();
        await flushSendTimers();
        if (mode === "first identity") {
          await expect(retry).resolves.toMatchObject({ confirmed: true });
          expect(messageMocks.writePaneMessage).toHaveBeenLastCalledWith(expect.objectContaining({
            agentSessionId: "thread", agentPid: 21, inputRevision: 7, source: null,
          }), "\r", true);
        } else {
          await expect(retry).resolves.toMatchObject({ reason: "target_changed", enterWritten: false });
          expect(messageMocks.verifyPaneMessage).not.toHaveBeenCalled();
        }
      },
    );

    it.each(["pending_prompt", "input_revision", "ambiguous"])("never continues %s", async reason => {
      messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: false, reason });
      await expect(handleSocketCommand("pane.send_text", args)).resolves.toMatchObject({ sent: false, reason });
      expect(messageMocks.preparePaneMessage).toHaveBeenCalledOnce();
      expect(messageMocks.writePaneMessage).toHaveBeenCalledOnce();
    });

    it.each(["combined", "guarded body", "guarded enter"])("keeps the caller's expectations (%s)", async step => {
      if (step !== "combined") {
        await handleSocketCommand("pane.send_text", { sessionId, text, ...(step === "guarded body" ? pin : {}) });
      }
      messageMocks.writePaneMessage.mockResolvedValueOnce(conflict);
      const result = handleSocketCommand("pane.send_text", step === "combined" ? { ...args, ...pin } : {
        sessionId, text: "", enter: true, ...(step === "guarded enter" ? { ...pin, expectedInputRevision: 8 } : {}),
      });
      await flushSendTimers();
      await expect(result).resolves.toMatchObject(conflict);
      expect(messageMocks.preparePaneMessage).toHaveBeenCalledOnce();
    });

    it.each([false, true])("bounds the whole message to five continuations (staged=%s)", async staged => {
      let input = 7;
      let count = 0;
      messageMocks.preparePaneMessage.mockImplementation(async () =>
        ({ guard: { ...changed(input), attentionId: String(count++) } }));
      messageMocks.writePaneMessage.mockImplementation(async (_guard, _data, submit) => {
        if (submit || count < 4) return conflict;
        input++;
        return accepted;
      });
      if (staged) await handleSocketCommand("pane.send_text", { sessionId, text });
      const result = handleSocketCommand("pane.send_text", staged ? { sessionId, text: "", enter: true } : args);
      await flushSendTimers();
      await expect(result).resolves.toMatchObject(conflict);
      expect(messageMocks.preparePaneMessage).toHaveBeenCalledTimes(6);
      expect(messageMocks.writePaneMessage.mock.calls.map(call => call[1])).toEqual([text, text, text, text, "\r", "\r", "\r"]);
    });
  });

  describe("staged draft revision fences", () => {
    const body = "one owned draft";
    let inputRevision: number;
    let agentSessionId: string;
    const expectations = (revision = 11, input = 7) => ({
      expectedAttentionId: null, expectedSessionEpoch: 5,
      expectedSessionRevision: revision, expectedInputRevision: input,
    });
    beforeEach(() => {
      inputRevision = 7;
      ipcMocks.getSessionInputRevision.mockImplementation(async () => inputRevision);
      agentSessionId = "original-thread";
      seedAttention(null, 11);
      const ws = workspace(); ws.panes[0].tabs[0].agentKind = "claude";
      mountRunningWorkspace(ws);
      terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["spinner"]);
      messageMocks.preparePaneMessage.mockImplementation(async (id, agentMessage, strictRevision) => {
        const current = useSessionAttentionStore.getState().attentionBySession[id]!;
        return { guard: { sessionId: id, sessionEpoch: current.sessionEpoch,
          attentionId: current.attentionId, sessionRevision: current.sessionRevision,
          inputRevision, agentMessage, strictRevision, agentSessionId, source: { readOffset: 3 } }, reason: null };
      });
      const nativeWrite = async (epoch: number, attention: string | null, revision: number,
        input: number, strict: boolean, data: string, native = false) => {
        const current = useSessionAttentionStore.getState().attentionBySession[sessionId]!;
        const reason = current.sessionEpoch !== epoch ? "session_epoch"
          : current.attentionId !== attention ? "attention_id"
          : strict && current.sessionRevision !== revision ? "session_revision"
          : inputRevision !== input ? (native ? `PTY_INPUT_REVISION_CONFLICT:${inputRevision}` : "input_revision") : null;
        if (reason) return { sent: false, reason };
        inputRevision += 1;
        await ipcMocks.writeToSession(sessionId, data);
        return { sent: true, reason: null };
      };
      messageMocks.writePaneMessage.mockImplementation(async (guard, data, submit) => {
        if (guard.agentSessionId !== agentSessionId) return { sent: false, reason: "target_changed" };
        const { kind } = useSessionAttentionStore.getState().attentionBySession[sessionId]!;
        if (kind === "input" || kind === "approval") return { sent: false, reason: "pending_prompt" };
        return nativeWrite(guard.sessionEpoch, guard.attentionId, guard.sessionRevision,
          guard.inputRevision + Number(submit), guard.strictRevision, data, true);
      });
      ipcMocks.writeToSessionGuarded.mockImplementation((_id, data, attention, epoch, revision, input) =>
        nativeWrite(epoch, attention, revision, input, true, data));
    });
    afterEach(() => usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} }));

    describe("Ctrl+S while a question waits", () => {
      const key = { sessionId, text: "\x13" };
      const ask = { ...expectations(), expectedAttentionId: "question" };
      const rule = "────────────";
      const send = (args: Record<string, unknown>) => handleSocketCommand("pane.send_text", { ...key, ...args });
      beforeEach(() => {
        seedAttention("question", 11);
        terminalBufferMocks.getTerminalBufferLines.mockReset().mockReturnValue([rule, "❯ draft", rule]);
      });

      it.each(["claude", "claude-codex"])("allows a single guarded byte behind a wrapped %s draft with no question ID", async agent => {
        seedAttention(null, 11);
        useSessionAttentionStore.setState({ seatBySession: { [sessionId]: sampleSeat("needs_answer") } });
        usePaneMetadataStore.getState().setLiveAgent(sessionId, agent, true);
        terminalBufferMocks.getTerminalBufferLines.mockReturnValue([rule, "❯ draft", "second line", rule]);
        messageMocks.preparePaneMessage.mockResolvedValue({ guard: null, reason: "pending_prompt" });
        await expect(send(expectations())).resolves.toMatchObject({ queuedBytes: 1 });
        expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledExactlyOnceWith(sessionId, "\x13", null, 5, 11, 7);
        seedAttention("question", 12);
        const enter = send({ ...ask, text: "", key: "enter", expectedSessionRevision: 12, expectedInputRevision: 8 });
        await flushSendTimers();
        await enter;
        expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "\x13"], [sessionId, "\r"]]);
        expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
      });

      it.each(["question", null])("uses the new input revision for Enter after stashing a staged body (attention=%s)", async attentionId => {
        seedAttention(null, 11);
        terminalBufferMocks.getTerminalBufferLines.mockReturnValueOnce([rule, "❯", rule]);
        await expect(send({ ...expectations(), text: body })).resolves.toMatchObject({ unverified: true });
        seedAttention(attentionId, 12);
        terminalBufferMocks.getTerminalBufferLines.mockReturnValue([rule, "❯ " + body, rule]);
        await expect(send({ ...expectations(12, 8), expectedAttentionId: attentionId })).resolves.toMatchObject({ queuedBytes: 1 });

        seedAttention(attentionId, 13);
        terminalBufferMocks.getTerminalBufferLines
          .mockReturnValueOnce(attentionId ? ["❯ 1. Yes", "  2. No", "Enter to select"] : [rule, "❯ ", rule])
          .mockReturnValue(["changed"]);
        const enter = send({ ...expectations(13, 9), expectedAttentionId: attentionId, text: "", key: "enter" });
        await flushSendTimers();
        await expect(enter).resolves.toMatchObject({ confirmed: true });
        expect(ipcMocks.writeToSessionGuarded.mock.calls).toEqual([
          [sessionId, "\x13", attentionId, 5, 12, 8], [sessionId, "\r", attentionId, 5, 13, 9],
        ]);
        expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body], [sessionId, "\x13"], [sessionId, "\r"]]);
        expect(messageMocks.writePaneMessage).toHaveBeenCalledOnce();
        expect(messageMocks.verifyPaneMessage).not.toHaveBeenCalled();
      });

      it("keeps the staged body when the native guard refuses Ctrl+S", async () => {
        seedAttention(null, 11);
        terminalBufferMocks.getTerminalBufferLines.mockReturnValueOnce([rule, "❯", rule]);
        await send({ ...expectations(), text: body });
        await expect(send(expectations())).resolves.toMatchObject({ sent: false, reason: "input_revision" });
        messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
        const enter = send({ ...expectations(11, 8), text: "", key: "enter" });
        await flushSendTimers();
        await expect(enter).resolves.toMatchObject({ confirmed: true });
        expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.anything(), body);
        expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body], [sessionId, "\r"]]);
      });

      it.each([
        ["named", ["──────── work ───", "❯ first", "  second", rule]],
        ["long session name", ["a very long session name ─", "❯ first", "  second", rule]],
        ["scrolled", ["─── ↑ 3 more", "  fourth", "  fifth", rule]],
        ["scrolled to blank lines", ["─── ↑ 3 more", "  ", "  ", rule]],
        ["numbered", [rule, "❯ 1. first", "  second", rule]],
      ] as const)("stashes a wrapped draft in a %s editor", async (_, rows) => {
        terminalBufferMocks.getTerminalBufferLines.mockReturnValue(rows);
        await expect(send(ask)).resolves.toMatchObject({ queuedBytes: 1 });
        expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledExactlyOnceWith(sessionId, "\x13", "question", 5, 11, 7);
        expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "\x13"]]);
      });

      it("does not treat a scrolled draft as a readable prompt for ordinary text", async () => {
        seedAttention(null, 11);
        terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["─── ↑ 3 more", "  fourth", rule]);
        await expect(send({ ...expectations(), text: body, requireEmptyPrompt: true }))
          .resolves.toMatchObject({ sent: false, reason: "prompt_unavailable" });
        expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
      });

      it.each([false, true])("checks the editor for a question only the backend knows about (visible=%s)", async visible => {
        seedAttention(null, 11);
        messageMocks.preparePaneMessage.mockResolvedValue({ guard: null, reason: "pending_prompt" });
        if (visible) terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["❯ 1. Yes", "  2. No", "Enter to select"]);
        const result = await send(expectations());
        expect(result).toMatchObject(visible ? { sent: false, reason: "pending_prompt" } : { queuedBytes: 1 });
        expect(ipcMocks.writeToSession.mock.calls).toEqual(visible ? [] : [[sessionId, "\x13"]]);
      });

      it.each([true, false])("blocks Ctrl+S after a failed Claude launch (question=%s)", async question => {
        if (!question) seedAttention(null, 11);
        usePaneMetadataStore.getState().setLiveAgent(sessionId, null, true);
        await expect(send(question ? ask : expectations())).resolves.toMatchObject({
          sent: false, reason: "claude_startup_timeout", textWritten: false, enterWritten: false,
        });
        expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
        expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
        expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
      });

      it.each(["codex", "grok", "agy", null])("rejects a saved Claude tab now running %s even with a question ID", async live => {
        usePaneMetadataStore.getState().setLiveAgent(sessionId, "claude", true, { agentSessionId: "used", startedAt: 1000, turnStartedAt: 1500 });
        usePaneMetadataStore.getState().setLiveAgent(sessionId, live, true);
        await expect(send(ask)).resolves.toMatchObject({ sent: false, reason: "pending_prompt" });
        expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
      });

      it.each(["all", ...Object.keys(ask)])("writes nothing when missing %s", async missing => {
        const fields: Record<string, unknown> = missing === "all" ? {} : { ...ask };
        delete fields[missing];
        await expect(send(fields)).resolves.toMatchObject({
          sent: false, reason: missing === "all" ? "pending_prompt" : "incomplete_expectations",
        });
        expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
      });

      it.each([
        { expectedSessionRevision: 10 }, { expectedSessionEpoch: 4 }, { expectedInputRevision: 6 },
        { expectedAttentionId: "old" }, { text: "\x13\x13" }, { text: "\x13\r" }, { key: "down" }, { enter: true },
      ])("never stashes on an outdated or compound request (case %#)", async extra => {
        const result = send({ ...ask, ...extra });
        await flushSendTimers();
        await expect(result).resolves.toMatchObject({ sent: false });
        expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
      });

      it.each(["\x13answer", "answer\x13", "\x0c", "2"])("does not exempt other input without an answer ID (case %#)", async text => {
        seedAttention(null, 11);
        messageMocks.preparePaneMessage.mockResolvedValue({ guard: null, reason: "pending_prompt" });
        await expect(send({ ...expectations(), text })).resolves.toMatchObject({ sent: false, reason: "pending_prompt" });
        expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
      });

      it("preserves a named answer even when the answer contains the byte", async () => {
        await send({ ...ask, text: "answer\x13" });
        expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "answer\x13"]]);
      });

      it.each([
        ["open question", ["Choose", "❯ 1. A", "  2. B", "Enter to select"]],
        ["open approval", ["Do you want to proceed?", "❯ 1. Yes", "  2. No"]],
        ["framed question", [rule, "❯ 1. Yes", "  2. No", rule, "Enter to select"]],
        ["framed approval", ["─── ↑ 3 more", "  fourth", rule, "Enter to confirm"]],
        ["name without a prompt", ["a very long session name ─", "  first", "  second", rule]],
        ["incomplete frame", ["─── ↑ 3 more", "  fourth"]],
        ["empty draft", [rule, "❯ ", rule]],
        ["existing stash", ["draft stashed", rule, "❯ another draft", rule]],
        ["unreadable editor", []],
      ] as const)("does not select or type into an %s", async (_, rows) => {
        terminalBufferMocks.getTerminalBufferLines.mockReturnValue(rows);
        await expect(send(ask)).resolves.toMatchObject({ sent: false });
        expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
      });

      it("checks the process again after reading the draft", async () => {
        terminalBufferMocks.getTerminalBufferLines.mockImplementationOnce(() => {
          usePaneMetadataStore.getState().setLiveAgent(sessionId, null, true);
          return [rule, "❯ draft", rule];
        });
        await expect(send(ask)).resolves.toMatchObject({ sent: false });
        expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
      });

      it.each(["claude", "claude-codex", "codex", "grok", "agy", null])("keeps the original byte when %s has no question", async agent => {
        seedAttention(null, 11);
        usePaneMetadataStore.getState().setLiveAgent(sessionId, "claude", true, { agentSessionId: "used", startedAt: 1000, turnStartedAt: 1500 });
        usePaneMetadataStore.getState().setLiveAgent(sessionId, agent, true);
        terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["ready"]);
        await expect(send(expectations())).resolves.toMatchObject({ queuedBytes: 1 });
        expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "\x13"]]);
      });
    });

    it.each(["prepare", "write", "text and key"])("restores the draft when only the PTY remembers the previous body (%s)", async step => {
      if (step !== "write") {
        messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: {
          sessionId, sessionEpoch: 5, inputRevision: 7, agentMessage: true, sendInProgress: true,
        } });
      } else {
        messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: false, reason: "send_in_progress" });
      }
      const pending = handleSocketCommand("pane.send_text", {
        sessionId, text: "second", ...(step === "text and key" ? { key: "tab" } : { enter: true }),
      });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({
        sent: false, reason: "send_in_progress", textWritten: false, enterWritten: false, restoreDraft: true,
        message: expect.stringContaining("ほかの文を送っている途中です"),
      });
      expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(step === "write" ? 1 : 0);
      expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    });

    it("sends a message right after a guarded Ctrl-L, which only repaints the screen", async () => {
      await expect(handleSocketCommand("pane.send_text", { sessionId, text: "\x0c", ...expectations() }))
        .resolves.toMatchObject({ queuedBytes: 1 });
      expect(messageMocks.writePaneMessage).toHaveBeenCalledExactlyOnceWith(
        expect.anything(), "\x0c", false, expect.objectContaining({ holdBody: false }));
      messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
      const next = handleSocketCommand("pane.send_text", { sessionId, text: "second", enter: true, ...expectations(11, 8) });
      await flushSendTimers();
      await expect(next).resolves.toMatchObject({ confirmed: true });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "\x0c"], [sessionId, "second"], [sessionId, "\r"]]);
    });

    it("does not repaint the screen while another message waits for its Enter", async () => {
      await expect(handleSocketCommand("pane.send_text", { sessionId, text: "first", ...expectations() }))
        .resolves.toMatchObject({ queuedBytes: 5 });
      await expect(handleSocketCommand("pane.send_text", { sessionId, text: "\x0c", ...expectations(11, 8) }))
        .resolves.toMatchObject({ sent: false, reason: "send_in_progress" });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "first"]]);
    });

    it("passes the guard deadline through a standalone Enter after a reload", async () => {
      const guardDeadlineMs = Date.now() + 1_000;
      ipcMocks.writeToSessionGuarded.mockResolvedValueOnce({ sent: false, reason: "send_deadline" });
      const pending = handleSocketCommand("pane.send_text", {
        sessionId, text: "", key: "enter", ...expectations(), guardDeadlineMs,
      }, undefined, Date.now() + 25_000);
      await vi.dynamicImportSettled();
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ reason: "send_deadline", enterWritten: false });
      expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledExactlyOnceWith(
        sessionId, "\r", null, 5, 11, 7, guardDeadlineMs);
      expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    });

    it("passes the guard deadline to the writer for the body and the separate Enter", async () => {
      const guardDeadlineMs = Date.now() + 10_000;
      const socketDeadline = Date.now() + 25_000;
      await handleSocketCommand("pane.send_text", { sessionId, text: body, ...expectations(), guardDeadlineMs },
        undefined, socketDeadline);
      const enter = handleSocketCommand("pane.send_text", {
        sessionId, text: "", key: "enter", ...expectations(11, 8), guardDeadlineMs,
      }, undefined, socketDeadline);
      await vi.dynamicImportSettled();
      await flushSendTimers();
      await enter;
      expect(messageMocks.writePaneMessage).toHaveBeenNthCalledWith(1, expect.anything(), body, false,
        { holdBody: true, guardDeadlineMs });
      expect(messageMocks.writePaneMessage).toHaveBeenNthCalledWith(2, expect.anything(), "\r", true,
        { holdBody: false, guardDeadlineMs });
    });

    it.each(["body", "composer", "peer", "guarded", "text and key"])(
      "refuses a competing %s without consuming or extending the staged draft", async mode => {
        await handleSocketCommand("pane.send_text", { sessionId, text: body, ...expectations() });
        const guard = messageMocks.writePaneMessage.mock.calls[0][0];
        await vi.advanceTimersByTimeAsync(69_999);
        const receivedAt = Date.now();
        const other = { sessionId, text: "second", ...(mode === "body" ? {} : mode === "text and key"
          ? { key: "tab" } : { enter: true }), ...(mode === "guarded" ? expectations(11, 8) : {}) };
        const pending = handleSocketCommand("pane.send_text", other, mode === "peer" ? {
          context: { command: "pane.send_text", receivedAt, deadline: receivedAt + 25_000 }, expiresAt: receivedAt + 20_000,
        } : undefined);
        await vi.dynamicImportSettled();
        await vi.advanceTimersByTimeAsync(0);
        await expect(pending).resolves.toMatchObject({
          sent: false, reason: "send_in_progress", restoreDraft: true, textWritten: false, enterWritten: false,
          message: expect.stringContaining("ほかの文を送っている途中です"),
        });
        expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
        messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
        if (mode === "body") {
          await vi.advanceTimersByTimeAsync(1);
          const next = handleSocketCommand("pane.send_text", { ...other, enter: true });
          await flushSendTimers();
          await expect(next).resolves.toMatchObject({ confirmed: true });
          expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body], [sessionId, "second"], [sessionId, "\r"]]);
        } else {
          const enter = handleSocketCommand("pane.send_text", { sessionId, text: "", enter: true, ...expectations(11, 8) });
          await flushSendTimers();
          await expect(enter).resolves.toMatchObject({ confirmed: true });
          expect(messageMocks.writePaneMessage).toHaveBeenLastCalledWith({ ...guard, strictRevision: false }, "\r", true);
          expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body], [sessionId, "\r"]]);
        }
      },
    );

    it.each(["edit", "new epoch", "clear"])("releases a competing send after %s", async mode => {
      await handleSocketCommand("pane.send_text", { sessionId, text: body });
      if (mode === "edit") inputRevision++;
      if (mode === "new epoch") useSessionAttentionStore.setState(state => ({ attentionBySession: {
        [sessionId]: { ...state.attentionBySession[sessionId]!, sessionEpoch: 6 },
      } }));
      if (mode === "clear") {
        await expect(handleSocketCommand("pane.send_text", { sessionId, text: "\x15", ...expectations(11, 8) }))
          .resolves.toMatchObject({ unverified: true });
      }
      messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
      const next = handleSocketCommand("pane.send_text", { sessionId, text: "next", enter: true });
      await flushSendTimers();
      await expect(next).resolves.toMatchObject({ confirmed: true });
      expect(ipcMocks.writeToSession.mock.calls.slice(-2)).toEqual([[sessionId, "next"], [sessionId, "\r"]]);
    });

    it.each([true, false])("checks a pinned body and keeps the receipt on a mismatched Enter (guarded=%s)", async guarded => {
      const send = (id: string) => handleSocketCommand("pane.send_text", { sessionId, text: body,
        expected_agent_session_id: id, ...(guarded ? expectations() : {}) });
      await expect(send("another")).resolves.toMatchObject({ reason: "target_changed", textWritten: false });
      await expect(send(agentSessionId)).resolves.toMatchObject({ unverified: true });
      const submit = (id: string) => handleSocketCommand("pane.send_text", { sessionId, text: "", enter: true,
        expectedAgentSessionId: id, ...(guarded ? expectations(11, 8) : {}) });
      const wrong = submit("another");
      await flushSendTimers();
      await expect(wrong).resolves.toMatchObject({ reason: "target_changed", textWritten: false, enterWritten: false });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
      messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
      const right = submit(agentSessionId);
      await flushSendTimers();
      await expect(right).resolves.toMatchObject({ confirmed: true });
      expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({ agentSessionId }), body);
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body], [sessionId, "\r"]]);
    });

    it("does not let an expired draft's Enter submit a newer body", async () => {
      await handleSocketCommand("pane.send_text", { sessionId, text: body, ...expectations() });
      await vi.advanceTimersByTimeAsync(70_000);
      await handleSocketCommand("pane.send_text", { sessionId, text: "later", ...expectations(11, 8) });
      const submit = (input: number) => handleSocketCommand("pane.send_text", {
        sessionId, text: "", key: "enter", ...expectations(11, input),
      });
      const late = submit(8);
      await flushSendTimers();
      await expect(late).resolves.toMatchObject({ sent: false, reason: "input_revision", enterWritten: false });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body], [sessionId, "later"]]);
      messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
      const current = submit(9);
      await flushSendTimers();
      await expect(current).resolves.toMatchObject({ confirmed: true });
      expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.anything(), "later");
    });

    it("rejects an unobservable conversation without auto-filling the tab's saved ID", async () => {
      messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: {
        sessionId, inputRevision, agentMessage: true, agentSessionId: null,
      } });
      await expect(handleSocketCommand("pane.send_text", { sessionId, text: body, expectedAgentSessionId: agentSessionId }))
        .resolves.toMatchObject({ sent: false, reason: "target_changed", textWritten: false });
      expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
    });

    it("does not submit a pinned draft after the conversation changes", async () => {
      await handleSocketCommand("pane.send_text", { sessionId, text: body, expectedAgentSessionId: agentSessionId });
      const original = agentSessionId;
      agentSessionId = "after-clear";
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter", expectedAgentSessionId: original });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ reason: "target_changed", enterWritten: false });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
    });

    it.each([true, false])("allows session-only echo changes for staged draft Enter (flag=%s)", async (flag) => {
      await handleSocketCommand("pane.send_text", { sessionId, text: body, ...expectations() });
      const guard = messageMocks.writePaneMessage.mock.calls[0][0];
      expect(guard.strictRevision).toBe(true);
      seedAttention(null, 12); // Output ingestion, without any new input.
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: "",
        ...expectations(11, 8), ...(flag ? { enter: true } : { key: "enter" }) });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ enterWritten: true });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body], [sessionId, "\r"]]);
      expect(messageMocks.writePaneMessage.mock.calls[1][0]).toEqual({ ...guard, strictRevision: false });
    });

    it.each(["PTY_INPUT_REVISION_CONFLICT:9", "input_revision"])("rejects changed input as stale_staged_draft without retyping or Enter (%s)", async (reason) => {
      await handleSocketCommand("pane.send_text", { sessionId, text: body, ...expectations() });
      // Input races the native write after the receipt has been checked.
      ipcMocks.getSessionInputRevision.mockImplementationOnce(async () => inputRevision++);
      if (reason === "input_revision") messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: false, reason });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter",
        ...expectations(11, 8) });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({
        sent: false, reason: "stale_staged_draft", textWritten: false, enterWritten: false,
      });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
    });

    it("discards an edited draft but still rejects an Enter with an old input revision", async () => {
      await handleSocketCommand("pane.send_text", { sessionId, text: body, ...expectations() });
      inputRevision += 1;
      const args = { sessionId, text: "", key: "enter", ...expectations(11, 8) };
      let pending = handleSocketCommand("pane.send_text", args);
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ sent: false, reason: "input_revision" });
      const nativeCalls = messageMocks.writePaneMessage.mock.calls.length;
      pending = handleSocketCommand("pane.send_text", args);
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ sent: false, reason: "input_revision" });
      expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(nativeCalls);
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
    });

    it.each(["human input", "new epoch", "/clear"])("checks the current Enter independently after %s", async mode => {
      await handleSocketCommand("pane.send_text", { sessionId, text: body, expectedAgentSessionId: agentSessionId });
      const epoch = mode === "new epoch" ? 6 : 5;
      if (mode !== "new epoch") inputRevision++;
      seedAttention(null, 12);
      useSessionAttentionStore.setState(state => ({ attentionBySession: {
        [sessionId]: { ...state.attentionBySession[sessionId]!, sessionEpoch: epoch },
      } }));
      if (mode === "/clear") {
        agentSessionId = "after-clear";
        ipcMocks.readAgentSessionMappings.mockResolvedValue({ [sessionId]: { agent_kind: "claude", session_id: agentSessionId } });
      }
      const input = inputRevision;
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", enter: true,
        ...expectations(12, input), expectedSessionEpoch: epoch,
        ...(mode === "/clear" ? { expectedAgentSessionId: agentSessionId } : {}) });
      await flushSendTimers();
      await pending;
      if (mode === "/clear") expect(ipcMocks.readAgentSessionMappings).toHaveBeenCalledWith([sessionId]);
      expect(ipcMocks.writeToSessionGuarded).toHaveBeenCalledExactlyOnceWith(sessionId, "\r", null, epoch, 12, input);
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body], [sessionId, "\r"]]);
      expect(messageMocks.writePaneMessage).toHaveBeenCalledOnce();
      expect(messageMocks.verifyPaneMessage).not.toHaveBeenCalled();
    });

    it.each([
      ["claude", "human input"], ["claude", "new epoch"], ["codex", "human input"], ["codex", "new epoch"],
    ] as const)("leaves a human draft in the %s editor when a bare Enter follows %s", async (agent, change) => {
      const ws = workspace(); ws.panes[0].tabs[0].agentKind = agent;
      mountRunningWorkspace(ws);
      const mark = agent === "claude" ? "❯ " : "› ";
      let editor = "";
      terminalBufferMocks.getTerminalBufferLines.mockImplementation(() => ["────────", mark + editor, "────────"]);
      await expect(handleSocketCommand("pane.send_text", { sessionId, text: body })).resolves.toMatchObject({ unverified: true });
      editor = "a_human_draft";
      if (change === "human input") inputRevision++;
      else useSessionAttentionStore.setState(state => ({ attentionBySession: {
        [sessionId]: { ...state.attentionBySession[sessionId]!, sessionEpoch: 6 },
      } }));
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter" });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({
        sent: false, reason: "stale_staged_draft", textWritten: false, enterWritten: false,
      });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
      expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
    });

    it.each([
      ["attachment", "D:\\work\\attachments\\20261222\\" + "a".repeat(32) + ".png"],
      ["existing file", "D:/pictures/sample.png"],
    ])("submits a guarded Codex body that ends in an image path (%s)", async (_, path) => {
      const ws = workspace(); ws.panes[0].tabs[0].agentKind = "codex";
      mountRunningWorkspace(ws);
      ipcMocks.resolveLocalPathLinks.mockResolvedValue([{ existingPrefix: path, isDir: false }]);
      const writes = () => ipcMocks.writeToSession.mock.calls.map(([, data]) => data);
      const written = "look at this\x1b[13;2u" + path;
      terminalBufferMocks.getTerminalBufferLines.mockImplementation(() =>
        writes().length ? ["› look at this", path, "────────"] : ["› Ask Codex", "────────"]);
      const first = handleSocketCommand("pane.send_text", { sessionId, text: "look at this\n" + path, ...expectations() });
      await flushSendTimers();
      await expect(first).resolves.toMatchObject({ unverified: true });
      // The caller expects its body to advance the input by one before it asks for Enter.
      expect(writes()).toEqual([written]);
      expect(inputRevision).toBe(8);
      messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
      const enter = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter", ...expectations(11, 8) });
      await flushSendTimers();
      await expect(enter).resolves.toMatchObject({ confirmed: true });
      expect(writes()).toEqual([written, "\r"]);
      expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({ codexImageCount: 0 }), written);
    });

    it.each(["selection", "digit"])("keeps a current question's Enter separate from the draft (%s)", async mode => {
      await handleSocketCommand("pane.send_text", { sessionId, text: body });
      seedAttention("question", 12);
      const answer = () => ({ sessionId, ...expectations(12, inputRevision), expectedAttentionId: "question" });
      if (mode === "digit") {
        await handleSocketCommand("pane.send_text", { ...answer(), text: "2" });
      }
      await expect(handleSocketCommand("pane.send_text", { ...answer(), text: "", key: "enter", expectedSessionRevision: 11 }))
        .resolves.toMatchObject({ sent: false, reason: "session_revision" });
      const input = inputRevision;
      const pending = handleSocketCommand("pane.send_text", { ...answer(), text: "", key: "enter" });
      await flushSendTimers();
      await pending;
      expect(ipcMocks.writeToSessionGuarded).toHaveBeenLastCalledWith(sessionId, "\r", "question", 5, 12, input);
      expect(ipcMocks.writeToSession.mock.calls.map(([, data]) => data))
        .toEqual(mode === "digit" ? [body, "2", "\r"] : [body, "\r"]);
      expect(messageMocks.writePaneMessage).toHaveBeenCalledOnce();
    });

    it("does not offer to retry a draft when a question's Enter times out", async () => {
      await handleSocketCommand("pane.send_text", { sessionId, text: body });
      seedAttention("question", 12);
      ipcMocks.readAgentSessionMappings.mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 2_000));
        return { [sessionId]: { agent_kind: "claude", session_id: agentSessionId } };
      });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter",
        ...expectations(12, 8), expectedAttentionId: "question", expectedAgentSessionId: agentSessionId,
      }, undefined, Date.now() + 1_500);
      await vi.dynamicImportSettled();
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ reason: "send_deadline", enterWritten: false });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
    });

    it.each([
      ["combined", "target_changed"], ["combined", "pending_prompt"], ["combined", "attention_id"],
      ["separate", "target_changed"], ["separate", "pending_prompt"], ["separate", "attention_id"],
    ])("protects the original body after a %s Enter returns %s", async (mode, reason) => {
      ipcMocks.writeToSession.mockImplementationOnce(async () => {
        messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: false, reason });
      });
      const combined = mode === "combined";
      if (!combined) await handleSocketCommand("pane.send_text", { sessionId, text: body, ...expectations() });
      const submit = { sessionId, text: "", enter: true, ...expectations(11, 8) };
      const pending = handleSocketCommand("pane.send_text", combined
        ? { sessionId, text: body, enter: true, ...expectations() } : submit);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(pending).resolves.toMatchObject({ sent: false, reason, textWritten: combined, enterWritten: false });
      await expect(handleSocketCommand("pane.send_text", { sessionId, text: "second" }))
        .resolves.toMatchObject({ sent: false, reason: "send_in_progress", restoreDraft: true });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
      messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
      const retry = handleSocketCommand("pane.send_text", submit);
      await flushSendTimers();
      await expect(retry).resolves.toMatchObject({ confirmed: true });
      expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.anything(), body);
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body], [sessionId, "\r"]]);
    });

    it("preserves the native input conflict reason for a non-staged send", async () => {
      const reason = "PTY_INPUT_REVISION_CONFLICT:8";
      messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: false, reason });
      await expect(handleSocketCommand("pane.send_text", { sessionId, text: body, ...expectations() }))
        .resolves.toMatchObject({ sent: false, reason, textWritten: false, enterWritten: false });
      expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    });

    it("keeps caller session expectations strict without a staged draft", async () => {
      seedAttention(null, 12);
      await expect(handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter",
        ...expectations() })).resolves.toMatchObject({ sent: false, reason: "session_revision" });
      expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
      expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    });

    it.each([
      ["claude", "input"], ["claude", "approval"],
      ["claude-codex", "input"], ["claude-codex", "approval"],
    ] as const)("withholds combined Enter when %s gets a new %s behind the draft", async (agent, kind) => {
      usePaneMetadataStore.getState().setLiveAgent(sessionId, agent, true);
      ipcMocks.writeToSession.mockImplementationOnce(async () => {
        terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["────────", "❯ " + body, "────────"]);
        useSessionAttentionStore.setState(state => ({ attentionBySession: {
          [sessionId]: { ...state.attentionBySession[sessionId]!, sessionRevision: 12, kind, attentionId: "new" },
        } }));
      });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: body, enter: true, ...expectations() });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({
        sent: false, reason: "pending_prompt", textWritten: true, enterWritten: false,
      });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
      expect(messageMocks.verifyPaneMessage).not.toHaveBeenCalled();

      // Only a live CLI can show what this byte does to the draft.
      await handleSocketCommand("pane.send_text", {
        sessionId, text: "\x13", ...expectations(12, 8), expectedAttentionId: "new",
      });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body], [sessionId, "\x13"]]);
    });

    it.each([
      ["typing", {}, "PTY_INPUT_REVISION_CONFLICT:9"],
      ["conversation", {}, "target_changed"],
      ["epoch", { sessionEpoch: 6 }, "session_epoch"],
      ["attention", { kind: "done", attentionId: "done" }, "attention_id"],
    ] as const)("withholds combined Enter after a change to %s", async (change, update, reason) => {
      ipcMocks.writeToSession.mockImplementationOnce(async () => {
        if (change === "typing") inputRevision++;
        if (change === "conversation") agentSessionId = "another-thread";
        useSessionAttentionStore.setState(state => ({ attentionBySession: {
          [sessionId]: { ...state.attentionBySession[sessionId]!, sessionRevision: 12, ...update },
        } }));
      });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: body, enter: true, ...expectations() });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ sent: false, reason, textWritten: true, enterWritten: false });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
      expect(messageMocks.preparePaneMessage).toHaveBeenCalledOnce();
      expect(messageMocks.verifyPaneMessage).not.toHaveBeenCalled();
    });

    it.each(["before preparation", "before writing"])("rejects a stale combined send %s", async when => {
      if (when === "before preparation") seedAttention(null, 12);
      else terminalBufferMocks.getTerminalBufferLines.mockImplementationOnce(() => {
        seedAttention(null, 12);
        return ["spinner"];
      });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: body, enter: true, ...expectations() });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ sent: false, reason: "session_revision" });
      expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    });

    const table = "item\tvalue\na\t1\nb\t2\nc\t3\nd\t4";
    it.each([
      ["claude", body, { enter: true }],
      ["claude-codex", body, { key: "enter" }],
      ["grok", body, { enter: true }],
      ["agy", body, { enter: true }],
      ["codex", table, { enter: true }],
      ["codex", table.replace(/\t/g, "    "), { key: "enter" }],
    ] as const)("submits once when only the %s echo advances the revision (case %#)", async (kind, text, submit) => {
      usePaneMetadataStore.getState().setLiveAgent(sessionId, kind, true);
      const written = kind === "codex" ? text.replace(/\t/g, "    ").replace(/\n/g, "\x1b[13;2u") : text;
      ipcMocks.writeToSession.mockImplementationOnce(async () => {
        seedAttention(null, 12);
        terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["────", ...("› " + written).split("\x1b[13;2u"), "────"]);
      });
      messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text, ...submit, ...expectations() });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject(kind === "agy"
        ? { confirmed: false, enterWritten: true, attempts: 1 }
        : { confirmed: true, attempts: 1 });
      const guard = messageMocks.writePaneMessage.mock.calls[0][0];
      expect(guard).toMatchObject({ strictRevision: true, sessionRevision: 11, inputRevision: 7 });
      expect(messageMocks.writePaneMessage.mock.calls).toEqual([
        kind === "agy" ? [guard, written, false, { holdBody: true }] : [guard, written, false],
        [{ ...guard, strictRevision: false }, "\r", true],
      ]);
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, written], [sessionId, "\r"]]);
    });

    it.each([
      ["caption and image", body, { enter: true }],
      ["two images", "D:/work/a.png", { key: "enter" }],
    ] as const)("allows each guarded Codex echo before the next write (%s)", async (_label, first, submit) => {
      usePaneMetadataStore.getState().setLiveAgent(sessionId, "codex", true);
      const second = "D:/work/b.png";
      const text = first + "\n" + second;
      const prompt: string[] = [];
      let image = 0;
      terminalBufferMocks.getTerminalBufferLines.mockImplementation(() =>
        ["› " + (prompt.join(" ") || "Ask Codex"), "────"]);
      ipcMocks.writeToSession.mockImplementation(async (_id, data) => {
        if (data === "\r") return;
        prompt.push(data === body ? body : "[Image #" + (++image) + "]");
        seedAttention(null, 11 + prompt.length);
      });
      messageMocks.verifyPaneMessage.mockResolvedValue({ confirmed: true });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text, ...submit, ...expectations() });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ confirmed: true, attempts: 1 });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, first], [sessionId, second], [sessionId, "\r"]]);
      const guard = messageMocks.writePaneMessage.mock.calls[0][0];
      expect(guard).toMatchObject({ strictRevision: true, sessionRevision: 11, inputRevision: 7 });
      const next = { ...guard, strictRevision: false, inputRevision: 8 };
      expect(messageMocks.writePaneMessage.mock.calls).toEqual([
        [guard, first, false, { holdBody: false }], [next, second, false], [next, "\r", true],
      ]);
      expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(
        expect.objectContaining({ source: guard.source, inputRevision: 8 }), text);
    });

    it("keeps the session revision strict after the agent exits to a shell", async () => {
      const store = usePaneMetadataStore.getState();
      store.setLiveAgent(sessionId, "claude", true, { agentSessionId, startedAt: 1000, turnStartedAt: 1500 });
      store.setLiveAgent(sessionId, null, true);
      // The native owner can still name the CLI that just exited.
      messageMocks.preparePaneMessage.mockResolvedValueOnce({ guard: {
        sessionId, agentSessionId, agentMessage: true, agentKind: "claude", sessionEpoch: 5,
        attentionId: null, sessionRevision: 11, inputRevision, strictRevision: true,
      } });
      ipcMocks.writeToSession.mockImplementationOnce(async () => seedAttention(null, 12));
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: body, enter: true, ...expectations() });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ sent: false, reason: "session_revision",
        textWritten: true, enterWritten: false });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
    });
  });
});
