import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleSocketCommand } from "../../src/components/layout/socketCommands";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import type { Pane, PaneTab, Workspace } from "../../src/types";

const ipcMocks = vi.hoisted(() => ({
  readAgentSessionMappings: vi.fn(),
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
const messageMocks = vi.hoisted(() => ({ preparePaneMessage: vi.fn(), writePaneMessage: vi.fn(), verifyPaneMessage: vi.fn() }));
vi.mock("../../src/lib/livebrief", async (original) => ({
  ...await original<typeof import("../../src/lib/livebrief")>(), ...messageMocks,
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

beforeEach(() => {
  vi.useFakeTimers();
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
  ipcMocks.getSessionInputRevision.mockResolvedValue(7);
  ipcMocks.writeToSession.mockResolvedValue(undefined);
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
    useWorkspaceListStore.setState({ workspaces: [ws] });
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

  it.each(["codex", "grok", "shell", "no image", "no paste", "relative path"] as const)(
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

describe("Codex launcher readiness", () => {
  const short = "タブを開いた直後の確認";
  const long = Array.from({ length: 20 }, (_, i) => ("第" + i + "行　" + "青い空を見上げる。".repeat(10))
    .slice(0, i === 19 ? 75 : 74)).join("\x1b[13;2u");
  const prompt = ["────", "› Ask Codex to do anything", "────"];
  let rows: string[];
  const guard = { sessionId, sessionEpoch: 5, sessionRevision: 11, inputRevision: 0, attentionId: null,
    agentKind: null, agentMessage: true, agentSessionId: null, agentPid: null, agentStartedAt: null };
  const writes = () => messageMocks.writePaneMessage.mock.calls.map(call => call[1]);
  beforeEach(async () => {
    const ws = workspace();
    Object.assign(ws.panes[0].tabs[0], { agentKind: "codex", launchEnv: { MYCMUX_LAUNCH_TARGET: "codex" } });
    useWorkspaceListStore.setState({ workspaces: [ws] });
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
      const first = { ...guard, agentKind: "codex", agentPid: 20, agentStartedAt: 30,
        ...(mode === "new identity" ? { agentKind: null, agentPid: null, agentStartedAt: null } : {}),
        ...(mode === "conversation" ? { agentSessionId: "old" } : {}) };
      const fresh = { ...first, agentKind: mode === "kind" ? "claude" : "codex",
        agentSessionId: "thread", agentPid: mode === "pid" ? 21 : 20, agentStartedAt: mode === "process start" ? 31 : 30,
        sessionEpoch: mode === "epoch" ? 6 : 5, inputRevision: 3, sessionRevision: 15 };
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
    useWorkspaceListStore.setState({ workspaces: [ws] });
    rows = empty;
    typed = echo;
    after = [];
    input = 7;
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
        else expect(again).toEqual([[{ ...first, inputRevision: 8, source: { readOffset: 9 } }, "\r", true]]);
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
    useWorkspaceListStore.setState({ workspaces: [ws] });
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
    useWorkspaceListStore.setState({ workspaces: [ws] });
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

  it("does not start a check for an external command", async () => {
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
    useWorkspaceListStore.setState({ workspaces: [ws] });
    const store = usePaneMetadataStore.getState();
    store.setLiveAgent(sessionId, kind, true);
    store.setLiveAgent(sessionId, live, true);
    // The native guard still carries the name of the CLI the tab was opened with.
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: { sessionId, sessionEpoch: 5, sessionRevision: 11,
      attentionId: null, inputRevision: 7, agentMessage: true, agentKind: kind, agentSessionId }, reason: null });
  }
  beforeEach(() => usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} }));
  afterEach(() => usePaneMetadataStore.setState({ metadata: {}, volatileMetadata: {} }));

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

describe("agy sends", () => {
  const writes = () => ipcMocks.writeToSession.mock.calls.map(([, data]) => data);
  function launched() {
    const ws = workspace();
    ws.panes[0].tabs[0].launchEnv = { MYCMUX_LAUNCH_TARGET: "agy" };
    useWorkspaceListStore.setState({ workspaces: [ws] });
  }
  async function send(args: Record<string, unknown>) {
    const pending = handleSocketCommand("pane.send_text", { sessionId, ...args });
    await flushSendTimers();
    return pending;
  }
  beforeEach(launched);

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
    useWorkspaceListStore.setState({ workspaces: [ws] });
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
    ["image alone", image],
    ["caption", "look" + newline + image],
    ["four images", ["look", image, image, image, image].join(newline)],
    ["multiple lines", ["one", "two", image].join(newline)],
  ])("waits for the Codex image path burst before one Enter (%s)", async (_, text) => {
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(Math.max(800, text.length * 3) - 1);
    expect(writes()).toEqual([text]);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes()).toEqual([text, "\r"]);
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ attempts: 1, confirmed: false, reason: "submit_unconfirmed" });
    expect(writes()).toEqual([text, "\r"]);
  });

  const lastWords = "最後に、ここまでの集計をもとに件数と金額を確認して、結果を表にまとめてから項目ごとに示してください。";
  const paragraph = ["長い説明".repeat(160), "› 引用の例", "───", "[Pasted Content 5 chars]", "次の指示".repeat(160), lastWords].join(newline);
  it.each([
    ["wrapped", paragraph, ["› 前の説明", "› 引用の例", "───", "[Pasted Content 5 chars]", lastWords.slice(0, 31), "   " + lastWords.slice(31)]],
    ["clipped", paragraph, ["途中から見える説明", lastWords]],
    ["path", paragraph + newline + image, [lastWords, image.slice(-42)]],
    ["image", paragraph + newline + image, [lastWords, "[Image #1]"]],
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
    const text = ["look", ...paths].join(newline);
    let rows = ["› Ask Codex"];
    terminalBufferMocks.getTerminalBufferLines.mockReset().mockImplementation(() => rows);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text, enter: true });
    await vi.dynamicImportSettled();
    rows = ["› look", "[Image #1]", "─────"];
    await vi.advanceTimersByTimeAsync(2_000);
    expect(writes()).toEqual([text]);
    rows = ["› look", ...paths, "─────"];
    await vi.advanceTimersByTimeAsync(399);
    expect(writes()).toEqual([text]);
    await vi.advanceTimersByTimeAsync(201);
    expect(writes()).toEqual([text, "\r"]);
    await flushSendTimers();
    await pending;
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
    useWorkspaceListStore.setState({ workspaces: [ws] });
    terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["spinner"]);
    await handleSocketCommand("pane.send_text", { sessionId, text: "日本語\n次の行" });
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", ...(flag ? { enter: true } : { key: "enter" }) });
    await flushSendTimers();
    await expect(pending).resolves.toMatchObject({ confirmed: false, enterWritten: true, outcome: "unknown" });
    expect(messageMocks.preparePaneMessage).toHaveBeenCalledOnce();
    expect(messageMocks.verifyPaneMessage).toHaveBeenCalledWith(expect.objectContaining({ sessionId }), "日本語\n次の行");
    expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, "日本語\n次の行"], [sessionId, "\r"]]);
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
    useWorkspaceListStore.setState({ workspaces: [ws] });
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
    useWorkspaceListStore.setState({ workspaces: [ws] });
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
        message: "質問・承認への回答待ちです。対象のターミナルか、ダッシュボードの質問カードから回答してください。" });
    expect(messageMocks.writePaneMessage).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
  });

  it("sends a Grok question to the terminal, the one place that can answer it", async () => {
    const ws = workspace();
    ws.panes[0].tabs[0].agentKind = "grok";
    useWorkspaceListStore.setState({ workspaces: [ws] });
    messageMocks.preparePaneMessage.mockResolvedValue({ guard: null, reason: "pending_prompt" });
    await expect(handleSocketCommand("pane.send_text", { sessionId, text: "do not answer", enter: true }))
      .resolves.toMatchObject({ sent: false, reason: "pending_prompt", message: "質問・承認への回答待ちです。対象のターミナルで回答してください。" });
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
    expect(terminalBufferMocks.getTerminalBufferLines).not.toHaveBeenCalled();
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
    await expect(handleSocketCommand("pane.send_text", {
      sessionId,
      text: "2",
      expectedAttentionId: "attention-a",
      expectedSessionEpoch: 5,
      expectedSessionRevision,
      expectedInputRevision: 7,
    })).resolves.toMatchObject({
      sent: false,
      reason: "session_revision",
    });
    expect(ipcMocks.writeToSession).not.toHaveBeenCalled();
    expect(ipcMocks.writeToSessionGuarded).not.toHaveBeenCalled();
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
    useWorkspaceListStore.setState({ workspaces: [ws] });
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

  it.each(["input", "approval"] as const)("does not turn a staged ordinary Enter into a new %s answer", async (kind) => {
    seedAttention("done-a", 11);
    useSessionAttentionStore.setState((state) => ({ attentionBySession: {
      ...state.attentionBySession, [sessionId]: { ...state.attentionBySession[sessionId]!, kind: "done", uiState: "done" },
    } }));
    const ws = workspace(); ws.panes[0].tabs[0].agentKind = "codex";
    useWorkspaceListStore.setState({ workspaces: [ws] });
    await handleSocketCommand("pane.send_text", { sessionId, text: "通常の下書き",
      expectedAttentionId: "done-a", expectedSessionEpoch: 5, expectedSessionRevision: 11, expectedInputRevision: 7 });
    const guard = messageMocks.writePaneMessage.mock.calls[0][0];
    seedAttention("new-question", 12);
    useSessionAttentionStore.setState((state) => ({ attentionBySession: {
      ...state.attentionBySession, [sessionId]: { ...state.attentionBySession[sessionId]!, kind },
    } }));
    messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: false, reason: "pending_prompt" });
    terminalBufferMocks.getTerminalBufferLines.mockReturnValueOnce(["question"]).mockReturnValue(["selection changed"]);
    const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter",
      expectedAttentionId: "new-question", expectedSessionEpoch: 5, expectedSessionRevision: 12, expectedInputRevision: 8 });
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
      strictRevision: false, inputRevision: 7, sessionRevision: 11, attentionId: null };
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
      useWorkspaceListStore.setState({ workspaces: [ws] });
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
          useWorkspaceListStore.setState({ workspaces: [ws] });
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
      useWorkspaceListStore.setState({ workspaces: [ws] });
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
    const expectations = (revision = 11, input = 7) => ({
      expectedAttentionId: null, expectedSessionEpoch: 5,
      expectedSessionRevision: revision, expectedInputRevision: input,
    });
    beforeEach(() => {
      inputRevision = 7;
      seedAttention(null, 11);
      const ws = workspace(); ws.panes[0].tabs[0].agentKind = "claude";
      useWorkspaceListStore.setState({ workspaces: [ws] });
      terminalBufferMocks.getTerminalBufferLines.mockReturnValue(["spinner"]);
      messageMocks.preparePaneMessage.mockImplementation(async (id, agentMessage, strictRevision) => {
        const current = useSessionAttentionStore.getState().attentionBySession[id]!;
        return { guard: { sessionId: id, sessionEpoch: current.sessionEpoch,
          attentionId: current.attentionId, sessionRevision: current.sessionRevision,
          inputRevision, agentMessage, strictRevision }, reason: null };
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
      messageMocks.writePaneMessage.mockImplementation((guard, data, submit) =>
        nativeWrite(guard.sessionEpoch, guard.attentionId, guard.sessionRevision,
          guard.inputRevision + Number(submit), guard.strictRevision, data, true));
      ipcMocks.writeToSessionGuarded.mockImplementation((_id, data, attention, epoch, revision, input) =>
        nativeWrite(epoch, attention, revision, input, true, data));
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
      inputRevision += 1; // ctrl-c, human typing, or another writer.
      if (reason === "input_revision") messageMocks.writePaneMessage.mockResolvedValueOnce({ sent: false, reason });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter",
        ...expectations(11, 8) });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({
        sent: false, reason: "stale_staged_draft", textWritten: false, enterWritten: false,
      });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
    });

    it("discards a refused staged draft before the next Enter call", async () => {
      await handleSocketCommand("pane.send_text", { sessionId, text: body, ...expectations() });
      inputRevision += 1;
      const args = { sessionId, text: "", key: "enter", ...expectations(11, 8) };
      let pending = handleSocketCommand("pane.send_text", args);
      await flushSendTimers();
      await pending;
      const nativeCalls = messageMocks.writePaneMessage.mock.calls.length;
      pending = handleSocketCommand("pane.send_text", args);
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ sent: false, reason: "input_revision" });
      expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(nativeCalls);
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
    });

    it.each(["session_epoch", "attention_id"] as const)("keeps the staged %s fence and discards refusal", async (reason) => {
      await handleSocketCommand("pane.send_text", { sessionId, text: body, ...expectations() });
      useSessionAttentionStore.setState((state) => ({ attentionBySession: {
        [sessionId]: { ...state.attentionBySession[sessionId]!,
          ...(reason === "session_epoch" ? { sessionEpoch: 6 } : { attentionId: "new-attention" }) },
      } }));
      const current = reason === "session_epoch" ? { expectedSessionEpoch: 6 } : { expectedAttentionId: "new-attention" };
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter",
        ...expectations(11, 8), ...current });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ sent: false, reason, textWritten: false, enterWritten: false });
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
      const calls = messageMocks.writePaneMessage.mock.calls.length;
      const again = handleSocketCommand("pane.send_text", { sessionId, text: "", key: "enter",
        ...expectations(10, 8), ...current });
      await flushSendTimers();
      await expect(again).resolves.toMatchObject({ sent: false, reason: "session_revision" });
      expect(messageMocks.writePaneMessage).toHaveBeenCalledTimes(calls);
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

    it("keeps text-and-Enter strict when output advances the session revision", async () => {
      messageMocks.writePaneMessage.mockImplementationOnce(async (guard, data) => {
        inputRevision += 1;
        await ipcMocks.writeToSession(sessionId, data);
        seedAttention(null, 12);
        return { sent: true, reason: null };
      });
      const pending = handleSocketCommand("pane.send_text", { sessionId, text: body, enter: true, ...expectations() });
      await flushSendTimers();
      await expect(pending).resolves.toMatchObject({ sent: false, reason: "session_revision",
        textWritten: true, enterWritten: false });
      expect(messageMocks.writePaneMessage.mock.calls[1][0].strictRevision).toBe(true);
      expect(ipcMocks.writeToSession.mock.calls).toEqual([[sessionId, body]]);
    });
  });
});
