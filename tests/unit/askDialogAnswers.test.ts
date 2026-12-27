import { beforeEach, describe, expect, it, vi } from "vitest";
import * as humanSent from "../../src/lib/humanSent";
import {
  submitAskQuestionChoice,
  submitAskQuestionMultiSelect,
  submitAskQuestionReview,
  submitAskQuestionText,
  toggleAskQuestionDraft,
  type AskQuestionDeps,
} from "../../src/components/dashboard/askQuestionRouting";
import { ingestAskQuestionLines, useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { playback, pressesOf, retyped, rowsOf } from "./fixtures/askDialog";

const PTY = "pty-ask";
let clock = 0;
let asked = 0;

/** The question of a recording on the terminal, with the answers going to it. */
function open(scene: Parameters<typeof playback>[0], from = 0, overrides: Partial<AskQuestionDeps> = {}) {
  const tape = playback(scene, from);
  // An attempt that stopped is remembered by the request it was for.
  const attentionId = `att-${asked += 1}`;
  const deps: Partial<AskQuestionDeps> = {
    readTail: async () => tape.rows(),
    readInputRevision: async () => 7 + tape.taken(),
    send: tape.send,
    attentionFor: () => ({
      sessionId: PTY, sessionEpoch: 3, attentionId, kind: "input", detail: "question",
      sessionRevision: 5, uiState: "waiting", stateSince: 1, occurrenceOrder: 1,
    }),
    sessionExists: () => true,
    claimPrompt: async () => true,
    isCurrentLaunch: async () => true,
    now: () => { clock += 1; return clock; },
    sleep: async () => {},
    waitTimeoutMs: 20,
    pollMs: 1,
    ...overrides,
  };
  clock += 1;
  ingestAskQuestionLines(PTY, tape.rows(), clock, 7);
  return { tape, deps };
}

const session = () => useAskQuestionStore.getState().bySession[PTY];

beforeEach(() => {
  vi.spyOn(humanSent, "noteHumanSent").mockImplementation(() => {}).mockClear();
  useAskQuestionStore.getState().resetForTests();
});

describe("answering the question dialog of Claude Code 2.1.356 and later", () => {
  it("gives a choice with its number alone", async () => {
    const { tape, deps } = open("choice");
    expect(await submitAskQuestionChoice(PTY, 2, deps)).toMatchObject({ ok: true, stopReason: null });
    expect(pressesOf(tape.sent)).toEqual(tape.presses());
    expect(session()).toMatchObject({ screen: null, stopReason: null, inFlight: false });
  });

  it.each([
    ["written", "数学を先頭にする"],
    ["writtenNarrow", "  北斗学院の成績票に合わせて、英語を先頭にしてください。数学はその次です。\n"],
    ["writtenLines", "数学を先頭にする\r\n英語はその次\r\n国語は最後"],
    ["writtenLong", Array(40).fill("北斗学院の成績票に合わせて、英語を先頭にしてください。").join("\n")],
    ["vimWritten", "数学を先頭にする"],
    ["vimWrittenNarrow", "数学を先頭にする"],
    ["vimWritten30", "数学を先頭にする"],
    ["vimWrittenLong", Array(40).fill("北斗学院の成績票に合わせて、英語を先頭にしてください。").join("\n")],
  ])("writes an answer in the user's own words and sees it there before Enter (%s)", async (scene, answer) => {
    const { tape, deps } = open(scene);
    expect(await submitAskQuestionText(PTY, answer, deps)).toMatchObject({ ok: true });
    expect(pressesOf(tape.sent)).toEqual(tape.presses());
    // As one paste, a line break in it is a line break and not Enter.
    expect(tape.sent[1].text).toMatch(/^\x1b\[200~[^\x1b]+\x1b\[201~$/);
    expect(session().screen).toBeNull();
  });

  it("goes on to the next question, which is not an error", async () => {
    const { tape, deps } = open("fourWritten");
    expect(await submitAskQuestionText(PTY, "五十音の順", deps)).toMatchObject({ ok: false, stopReason: "needs_confirmation" });
    expect(tape.at()).toBe(3);
    expect(session().screen).toMatchObject({ header: "平均の桁", tabs: [{ answered: true }, { active: true }, {}, {}] });
  });

  it("answers several questions one by one, and leaves the last word to the user", async () => {
    const { tape, deps } = open("four");
    for (const choice of [1, 2, 1]) {
      expect(await submitAskQuestionChoice(PTY, choice, deps)).toMatchObject({ stopReason: "needs_confirmation" });
    }
    expect(await submitAskQuestionChoice(PTY, 2, deps)).toMatchObject({ ok: true });
    expect(session().screen?.kind).toBe("review");
    expect(tape.at()).toBe(4);
    expect(await submitAskQuestionReview(PTY, deps)).toMatchObject({ ok: true });
    expect(pressesOf(tape.sent)).toEqual(tape.presses());
    expect(session().screen).toBeNull();
  });

  it("ticks the choices and sends them from the row under them", async () => {
    const { tape, deps } = open("several");
    toggleAskQuestionDraft(PTY, 1);
    expect(await submitAskQuestionMultiSelect(PTY, deps)).toMatchObject({ ok: true });
    expect(pressesOf(tape.sent)).toEqual(tape.presses());
    expect(session().screen).toBeNull();
  });

  it("walks from the row the cursor is on", async () => {
    const { tape, deps } = open("severalMoved", 3);
    toggleAskQuestionDraft(PTY, 1);
    expect(await submitAskQuestionMultiSelect(PTY, deps)).toMatchObject({ ok: true });
    expect(pressesOf(tape.sent)).toEqual(tape.presses());
  });

  it.each(["severalWritten", "vimSeveralWritten"])("sends the ticked choices together with the user's own words (%s)", async (scene) => {
    const { tape, deps } = open(scene);
    toggleAskQuestionDraft(PTY, 1);
    expect(await submitAskQuestionText(PTY, "2 回目の最高点", deps)).toMatchObject({ ok: true });
    expect(pressesOf(tape.sent)).toEqual(tape.presses());
  });

  it("answers a question with boxes that comes first among several", async () => {
    const { tape, deps } = open("severalFirst");
    toggleAskQuestionDraft(PTY, 1);
    expect(await submitAskQuestionMultiSelect(PTY, deps)).toMatchObject({ stopReason: "needs_confirmation" });
    expect(session().screen).toMatchObject({ header: "科目の順", multiSelect: false });
    expect(await submitAskQuestionChoice(PTY, 2, deps)).toMatchObject({ ok: true });
    expect(session().screen?.answers).toEqual([{ label: "足す列", answer: "平均点" }, { label: "科目の順", answer: "科目の順 B" }]);
    expect(await submitAskQuestionReview(PTY, deps)).toMatchObject({ ok: true });
    expect(pressesOf(tape.sent)).toEqual(tape.presses());
  });

  it("goes on from the user's own words beside ticked choices to the next question, in the vim editor mode too", async () => {
    const { tape, deps } = open("vimSeveralFirst");
    toggleAskQuestionDraft(PTY, 1);
    expect(await submitAskQuestionText(PTY, "2 回目の最高点", deps)).toMatchObject({ stopReason: "needs_confirmation" });
    expect(await submitAskQuestionChoice(PTY, 1, deps)).toMatchObject({ ok: true });
    expect(session().screen?.answers).toEqual([{ label: "足す列", answer: "平均点, 2 回目の最高点" }, { label: "科目の順", answer: "科目の順 A" }]);
    expect(await submitAskQuestionReview(PTY, deps)).toMatchObject({ ok: true });
    expect(pressesOf(tape.sent)).toEqual(tape.presses());
  });

  it("answers a question with boxes that comes last, and does not send the review by itself", async () => {
    const { tape, deps } = open("severalLast");
    expect(await submitAskQuestionChoice(PTY, 1, deps)).toMatchObject({ stopReason: "needs_confirmation" });
    toggleAskQuestionDraft(PTY, 2);
    expect(await submitAskQuestionMultiSelect(PTY, deps)).toMatchObject({ ok: true });
    expect(session().screen?.kind).toBe("review");
    expect(tape.at()).toBe(tape.presses().length - 1);
  });

  it.each(["leaveWritten", "vimLeaveWritten"])("does not type a number into what is being written in the terminal (%s)", async (scene) => {
    const { tape, deps } = open(scene, 2);
    expect(await submitAskQuestionChoice(PTY, 2, deps)).toMatchObject({ ok: true });
    expect(pressesOf(tape.sent)).toEqual([{ key: "up" }, { text: "2" }]);
  });
});

describe("an answer that cannot be given", () => {
  it("leaves alone what someone has written in the terminal, unless it is the same answer", async () => {
    const { tape, deps } = open("written", 2);
    expect(await submitAskQuestionText(PTY, "英語を先頭にする", deps)).toMatchObject({ ok: false, stopReason: "typed_in_terminal" });
    expect(tape.sent).toEqual([]);
    expect(session()).toMatchObject({ stopReason: "typed_in_terminal", inFlight: false });
    expect(session().screen).not.toBeNull();
    expect(await submitAskQuestionText(PTY, "数学を先頭にする", deps)).toMatchObject({ ok: true });
    expect(pressesOf(tape.sent)).toEqual([{ key: "enter" }]);
  });

  it("does not press Enter on an answer it cannot see, and lets it be tried again", async () => {
    let shows = false;
    const claimPrompt = vi.fn(async () => true).mockResolvedValueOnce(true).mockResolvedValue(false);
    const { tape, deps } = open("written", 0, {
      claimPrompt,
      readTail: async () => (tape.at() === 2 && !shows ? rowsOf("written", 1) : tape.rows()),
    });
    expect(await submitAskQuestionText(PTY, "数学を先頭にする", deps)).toMatchObject({ ok: false, stopReason: "unconfirmed_text" });
    expect(pressesOf(tape.sent)).toEqual([{ text: "4" }, { text: "数学を先頭にする" }]);
    expect(session()).toMatchObject({ stopReason: "unconfirmed_text", inFlight: false });
    // The terminal was only slow: what it shows now is the answer, so Enter is all that is left.
    shows = true;
    expect(await submitAskQuestionText(PTY, "数学を先頭にする", deps)).toMatchObject({ ok: true });
    expect(pressesOf(tape.sent).slice(2)).toEqual([{ key: "enter" }]);
    expect(claimPrompt).toHaveBeenCalledTimes(1);
  });

  it("does not write an answer again that has not been drawn yet, unless someone typed in between", async () => {
    let cleared: ReturnType<typeof playback> | null = null;
    const { tape, deps } = open("written", 0, {
      readInputRevision: async () => 7 + tape.taken() + (cleared ? 1 + cleared.taken() : 0),
      readTail: async () => cleared?.rows() ?? (tape.at() === 2 ? rowsOf("written", 1) : tape.rows()),
      send: async (args) => (cleared ?? tape).send(args),
    });
    expect(await submitAskQuestionText(PTY, "数学を先頭にする", deps)).toMatchObject({ stopReason: "unconfirmed_text" });
    expect(await submitAskQuestionText(PTY, "数学を先頭にする", deps)).toMatchObject({ stopReason: "unconfirmed_text" });
    expect(pressesOf(tape.sent)).toEqual([{ text: "4" }, { text: "数学を先頭にする" }]);
    // The row is empty and someone has been at the keys: what was written is gone.
    cleared = playback("written", 1);
    expect(await submitAskQuestionText(PTY, "数学を先頭にする", deps)).toMatchObject({ ok: true });
    expect(pressesOf(cleared.sent)).toEqual([{ text: "数学を先頭にする" }, { key: "enter" }]);
  });

  it("does not press Enter in a terminal that has been started again", async () => {
    let sessionEpoch = 3;
    const attentionFor = () => ({
      sessionId: PTY, sessionEpoch, attentionId: "restarted", kind: "input", detail: "question",
      sessionRevision: 5, uiState: "waiting", stateSince: 1, occurrenceOrder: 1,
    }) as const;
    const { tape, deps } = open("written", 0, { attentionFor });
    const { send } = deps;
    deps.send = async (args) => { const sent = await send!(args); if (tape.at() === 2) sessionEpoch = 4; return sent; };
    expect(await submitAskQuestionText(PTY, "数学を先頭にする", deps)).toMatchObject({ ok: false, stopReason: "attention_mismatch" });
    expect(pressesOf(tape.sent)).toEqual([{ text: "4" }, { text: "数学を先頭にする" }]);
  });

  it("goes to the request it was begun for, even when the same is asked again", async () => {
    let request = "first";
    const attentionFor = () => ({
      sessionId: PTY, sessionEpoch: 3, attentionId: request, kind: "input", detail: "question",
      sessionRevision: 5, uiState: "waiting", stateSince: 1, occurrenceOrder: 1,
    }) as const;
    const { tape, deps } = open("written", 0, { attentionFor });
    const { send } = deps;
    deps.send = async (args) => { const sent = await send!(args); if (args.text === "4") request = "again"; return sent; };
    expect(await submitAskQuestionText(PTY, "数学を先頭にする", deps)).toMatchObject({ ok: false, stopReason: "attention_mismatch" });
    expect(pressesOf(tape.sent)).toEqual([{ text: "4" }]);
  });

  it("writes an answer that is the same as the words of the empty row", async () => {
    const { tape, deps } = open(retyped("written", "数学を先頭にする", "Type something else"));
    expect(await submitAskQuestionText(PTY, "Type something else", deps)).toMatchObject({ ok: true });
    expect(pressesOf(tape.sent)).toEqual([{ text: "4" }, { text: "Type something else" }, { key: "enter" }]);
  });

  it("does not send ticked choices with words that someone else has typed beside them", async () => {
    const { tape, deps } = open("several");
    toggleAskQuestionDraft(PTY, 1);
    const { readTail } = deps;
    deps.readTail = async (...args) => (await readTail!(...args)).map((row) => (
      tape.at() >= 6 ? row.replace("[ ] Type something else", "[\u2714] 明日") : row));
    expect(await submitAskQuestionMultiSelect(PTY, deps)).toMatchObject({ ok: false, stopReason: "typed_in_terminal" });
    expect(pressesOf(tape.sent)).not.toContainEqual({ key: "enter" });
  });

  it("does not give the same answer twice when it may have arrived", async () => {
    const claimPrompt = vi.fn(async () => false).mockResolvedValueOnce(true);
    const { tape, deps } = open("choice", 0, { claimPrompt, readTail: async () => rowsOf("choice") });
    expect(await submitAskQuestionChoice(PTY, 2, deps)).toMatchObject({ ok: false, stopReason: "timed_out" });
    expect(await submitAskQuestionChoice(PTY, 2, deps)).toMatchObject({ ok: false, stopReason: "already_answered" });
    expect(tape.sent).toHaveLength(1);
    // Pressing again has to say something.
    expect(session()).toMatchObject({ stopReason: "already_answered", inFlight: false });
  });

  it("may be tried again when the terminal refused it", async () => {
    const claimPrompt = vi.fn(async () => false).mockResolvedValueOnce(true);
    let refuses = true;
    const { tape, deps } = open("choice", 0, {
      claimPrompt, send: async (args) => refuses ? { sent: false, reason: "input_revision" } : tape.send(args),
    });
    expect(await submitAskQuestionChoice(PTY, 2, deps)).toMatchObject({ ok: false, stopReason: "session_revision_mismatch" });
    refuses = false;
    expect(await submitAskQuestionChoice(PTY, 2, deps)).toMatchObject({ ok: true });
    expect(claimPrompt).toHaveBeenCalledTimes(1);
  });

  it("stops when another question has taken its place", async () => {
    const { tape, deps } = open("written", 0, { readTail: async () => rowsOf("four") });
    expect(await submitAskQuestionText(PTY, "数学を先頭にする", deps)).toMatchObject({ ok: false, stopReason: "stale_question" });
    expect(tape.sent).toEqual([]);
  });

  it("takes no words where there is no row for them, and no keys among the words", async () => {
    const review = open("four", 4);
    expect(await submitAskQuestionText(PTY, "やめて", review.deps)).toMatchObject({ ok: false, stopReason: "ambiguous" });
    expect(review.tape.sent).toEqual([]);

    useAskQuestionStore.getState().resetForTests();
    const { tape, deps } = open("written");
    expect(await submitAskQuestionText(PTY, " \x1b\n", deps)).toMatchObject({ ok: false });
    expect(tape.sent).toEqual([]);
    expect(await submitAskQuestionText(PTY, "数学を\x1b先頭に\x03する", deps)).toMatchObject({ ok: true });
    expect(tape.sent[1].text).toBe("\x1b[200~数学を先頭にする\x1b[201~");
  });
});
