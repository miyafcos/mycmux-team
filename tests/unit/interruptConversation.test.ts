import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ write: vi.fn(), read: vi.fn() }));
vi.mock("../../src/components/terminal/terminalCache", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/components/terminal/terminalCache")>(),
  chunkedWrite: mocks.write,
}));
vi.mock("../../src/components/layout/socketCommands", () => ({ readPaneTail: mocks.read }));

import { endReplyStop, escapeReply, inputBoxMode, stopReply } from "../../src/lib/interruptConversation";
import { useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { useSessionAttentionStore, type SessionAttention } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";
import { rowsOf } from "./fixtures/askDialog";

const PTY = "pty-stop";
const running = sampleSeat("working", { turn_active: true, turn_started_at: 1 });
const attention = (kind: SessionAttention["kind"] = "none"): SessionAttention => ({
  sessionId: PTY, sessionEpoch: 1, attentionId: kind === "none" ? null : "prompt", kind, detail: null,
  sessionRevision: 1, uiState: "working", stateSince: 1, occurrenceOrder: 1,
});
/** The input box while a reply runs: taking text in the vim editor mode, and after the Esc that ends that. */
const [WRITING, COMMANDS] = [rowsOf("vimStopped", 0), rowsOf("vimStopped", 1)];
const PLAIN = COMMANDS.map(row => row.replace("esc to interrupt", "esc to interrupt · ← for agents"));

const show = (...screens: string[][]) => {
  screens.slice(0, -1).forEach(screen => mocks.read.mockResolvedValueOnce(screen));
  mocks.read.mockResolvedValue(screens[screens.length - 1]);
};
const stop = (agentKind = "claude") => stopReply(PTY, agentKind, running, 1);
const keys = () => mocks.write.mock.calls.map(([, data]) => data);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.read.mockReset();
  useLiveBriefStore.getState().reset();
  useAskQuestionStore.getState().resetForTests();
  useSessionAttentionStore.setState({ seatBySession: { [PTY]: running }, attentionBySession: { [PTY]: attention() } });
});
afterEach(() => {
  endReplyStop(PTY);
  vi.useRealTimers();
});

describe("stopping a reply of Claude Code", () => {
  it("knows the vim editor mode by what stands under the input box", () => {
    expect(inputBoxMode(WRITING)).toBe("INSERT");
    expect(inputBoxMode(COMMANDS)).toBe("");
    expect(inputBoxMode(PLAIN)).toBe("");
    const draft = WRITING.map(row => row.startsWith("❯") && !row.includes("【") ? "❯ あとで直す\n  次の行" : row).join("\n").split("\n");
    expect(inputBoxMode(draft)).toBe("INSERT");
    // A question being answered names the mode too, and has no input box.
    for (const step of [0, 1, 2]) expect(inputBoxMode([...WRITING.slice(0, 5), ...rowsOf("vimWritten", step)])).toBeNull();
    // Rules can also stand around something that takes no text.
    expect(inputBoxMode(["─".repeat(80), "  国語,数学,英語", "─".repeat(80), "Do you want to create scores.csv?"])).toBeNull();
    expect(inputBoxMode([])).toBeNull();
  });

  it.each([["plain", PLAIN], ["after the Esc of someone at the terminal", COMMANDS]])("takes one Esc (%s)", async (_, screen) => {
    show(screen);
    expect(stop()).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(keys()).toEqual(["\x1b"]);
  });

  it.each(["claude", "claude-codex"])("takes a second Esc once the first one has ended the writing in the vim editor mode (%s)", async (kind) => {
    show(WRITING, WRITING, WRITING, COMMANDS);
    expect(stop(kind)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(keys()).toEqual(["\x1b"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(keys()).toEqual(["\x1b"]);
    await vi.advanceTimersByTimeAsync(4_800);
    expect(keys()).toEqual(["\x1b", "\x1b"]);
  });

  it("does not press again when the reply has ended, or a question has come up", async () => {
    show(WRITING, COMMANDS);
    stop();
    await vi.advanceTimersByTimeAsync(0);
    useSessionAttentionStore.setState({ seatBySession: { [PTY]: sampleSeat("ended") } });
    await vi.advanceTimersByTimeAsync(4_900);
    expect(keys()).toEqual(["\x1b"]);

    endReplyStop(PTY);
    mocks.write.mockClear();
    mocks.read.mockReset();
    useSessionAttentionStore.setState({ seatBySession: { [PTY]: running } });
    show(WRITING, rowsOf("permission"));
    stop();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(keys()).toEqual(["\x1b"]);
  });

  it.each([
    ["a question", rowsOf("choice")], ["a permission", rowsOf("permission")],
    ["a permission below the input box", [...COMMANDS, "Do you want to proceed?", "❯ 1. Yes", "  2. No", "esc to cancel"]],
  ])("does not turn down %s that the session has not told of yet", async (_, asked) => {
    show(asked);
    stop();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(keys()).toEqual([]);

    endReplyStop(PTY);
    mocks.read.mockReset();
    show(WRITING, asked);
    stop();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(keys()).toEqual(["\x1b"]);
  });

  it("gives up on a second Esc by the clock, however long each look at the screen takes", async () => {
    const slowly = (screen: string[]) => () => new Promise(resolve => setTimeout(() => resolve(screen), 300));
    mocks.read.mockImplementation(slowly(WRITING));
    stop();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(keys()).toEqual(["\x1b"]);
    mocks.read.mockImplementation(slowly(COMMANDS));
    await vi.advanceTimersByTimeAsync(1_900);
    expect(keys()).toEqual(["\x1b"]);
  });

  it("presses nothing when the reply ended while the screen was being read", async () => {
    let done = (_: string[]) => {};
    mocks.read.mockReturnValue(new Promise(resolve => { done = resolve; }));
    stop();
    useSessionAttentionStore.setState({ attentionBySession: { [PTY]: attention("approval") } });
    done(PLAIN);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(keys()).toEqual([]);
  });

  it("still takes one Esc when the screen cannot be read", async () => {
    mocks.read.mockRejectedValue(new Error("no terminal buffer"));
    stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(keys()).toEqual(["\x1b"]);

    endReplyStop(PTY);
    mocks.read.mockReturnValue(new Promise(() => {}));
    stop();
    await vi.advanceTimersByTimeAsync(400);
    expect(keys()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(keys()).toEqual(["\x1b", "\x1b"]);
  });

  it("does the same for Esc without the state of its session", async () => {
    useSessionAttentionStore.setState({ seatBySession: {}, attentionBySession: {} });
    show(WRITING, COMMANDS);
    expect(escapeReply(PTY, "claude")).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(keys()).toEqual(["\x1b", "\x1b"]);
  });
});

it("stops the reply of another program at once, without a look at its screen", () => {
  expect(stop("codex")).toBe(true);
  expect(keys()).toEqual(["\x1b"]);
  expect(mocks.read).not.toHaveBeenCalled();
});
