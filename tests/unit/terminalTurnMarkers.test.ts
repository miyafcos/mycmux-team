// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error @xterm/headless@6.0.0 publishes this ESM file without colocated declarations.
import { Terminal as PublishedTerminal } from "@xterm/headless/lib-headless/xterm-headless.mjs";
import type { Terminal } from "@xterm/xterm";

import {
  evictTerminalCache,
  liveTerms,
  pruneTurnMarks,
  termCache,
  terminalTurnMarks,
} from "../../src/components/terminal/terminalCache";
import {
  __noteTurnSubmitUnverifiedForTests,
  __resetTurnMarkSnapshotsForTests,
  capTurnMarkPersistSnapshots,
  clearTurnMarks,
  getTurnMarkData,
  getTurnMarkPersistSnapshot,
  noteRestoreBoundaryTurn,
  noteTurnInput,
  noteTurnSubmit,
  reanchorTurnMarks,
  RESTORE_BOUNDARY_LABEL,
  seedTurnMarkSnapshots,
  snapshotTurnMarksForReset,
  TURN_MARK_PERSIST_LABEL_MAX,
  TURN_MARK_PERSIST_MAX,
  TURN_MARKS_EVENT,
} from "../../src/components/terminal/terminalTurnMarkers";

type HeadlessTerminalConstructor = typeof import("@xterm/headless").Terminal;
type HeadlessTerminal = InstanceType<HeadlessTerminalConstructor>;

const Terminal = PublishedTerminal as HeadlessTerminalConstructor;

function write(term: HeadlessTerminal, data: string): Promise<void> {
  return new Promise((resolve) => {
    term.write(data, resolve);
  });
}

const attachedSessionIds: string[] = [];

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function attach(sessionId: string, options?: { cols?: number; rows?: number; scrollback?: number }) {
  attachedSessionIds.push(sessionId);
  const term = new Terminal({
    cols: options?.cols ?? 20,
    rows: options?.rows ?? 8,
    scrollback: options?.scrollback ?? 50,
    allowProposedApi: true,
  });
  liveTerms.set(sessionId, term as unknown as Terminal);
  return term;
}

afterEach(() => {
  vi.useRealTimers();
  for (const sessionId of [...terminalTurnMarks.keys(), ...attachedSessionIds]) {
    clearTurnMarks(sessionId);
  }
  attachedSessionIds.length = 0;
  for (const term of liveTerms.values()) {
    term.dispose();
  }
  liveTerms.clear();
  termCache.clear();
  __resetTurnMarkSnapshotsForTests();
});

describe("terminal turn markers", () => {
  it("places the marker on a later line after Japanese wrap", async () => {
    const sessionId = "wrap-ja";
    const term = attach(sessionId, { cols: 10, rows: 6, scrollback: 20 });
    await write(term, "日本語の折り返しを起こすための長い文章です");
    __noteTurnSubmitUnverifiedForTests(sessionId, "折り返し後", 1_000);
    const marks = getTurnMarkData(sessionId);
    expect(marks).toHaveLength(1);
    expect(marks[0]?.line).toBeGreaterThan(0);
    expect(marks[0]?.label).toBe("折り返し後");
  });

  it("drops marks whose buffer line was trimmed by scrollback overflow", async () => {
    const sessionId = "overflow";
    const term = attach(sessionId, { cols: 20, rows: 4, scrollback: 4 });
    const displayedTotals: number[] = [];
    const onTurnMarks = (event: Event): void => {
      if ((event as CustomEvent<{ sessionId?: string }>).detail?.sessionId === sessionId) {
        displayedTotals.push(getTurnMarkData(sessionId).length);
      }
    };
    window.addEventListener(TURN_MARKS_EVENT, onTurnMarks);
    await write(term, "keep\r\n");
    __noteTurnSubmitUnverifiedForTests(sessionId, "oldest-turn", 1_000);
    await write(term, "second\r\n");
    __noteTurnSubmitUnverifiedForTests(sessionId, "newest-turn", 2_000);
    expect(getTurnMarkData(sessionId)).toHaveLength(2);
    expect(displayedTotals.at(-1)).toBe(2);
    for (let index = 0; index < 12; index += 1) {
      await write(term, `overflow-${index}\r\n`);
    }
    expect(pruneTurnMarks(sessionId)).toHaveLength(0);
    expect(getTurnMarkData(sessionId)).toEqual([]);
    expect(displayedTotals.at(-1)).toBe(0);
    window.removeEventListener(TURN_MARKS_EVENT, onTurnMarks);
  });

  it("disposes the oldest mark when the 201st is recorded", async () => {
    const sessionId = "cap";
    const term = attach(sessionId, { cols: 40, rows: 10, scrollback: 400 });
    for (let index = 0; index < 201; index += 1) {
      await write(term, `turn-${index}\r\n`);
      __noteTurnSubmitUnverifiedForTests(sessionId, `turn-label-${index}`, 1_000 + index * 300);
    }
    const marks = getTurnMarkData(sessionId);
    expect(marks).toHaveLength(200);
    expect(marks[0]?.label).toBe("turn-label-1");
    expect(marks[199]?.label).toBe("turn-label-200");
  });

  it("does not register a mark after entering the alternate screen", async () => {
    const sessionId = "alt";
    const term = attach(sessionId, { cols: 20, rows: 8, scrollback: 20 });
    await write(term, "before\r\n");
    __noteTurnSubmitUnverifiedForTests(sessionId, "normal-turn", 1_000);
    expect(getTurnMarkData(sessionId)).toHaveLength(1);
    await write(term, "\x1b[?1049h");
    expect(term.buffer.active.type).toBe("alternate");
    __noteTurnSubmitUnverifiedForTests(sessionId, "alt-turn", 2_000);
    expect(getTurnMarkData(sessionId)).toHaveLength(1);
    expect(getTurnMarkData(sessionId)[0]?.label).toBe("normal-turn");
  });

  it("does not mark a fake turn for DA plus a bare enter", async () => {
    const sessionId = "fake-turn";
    attach(sessionId);
    noteTurnInput(sessionId, "\x1b[?1;2c\r");
    expect(getTurnMarkData(sessionId)).toHaveLength(0);
  });

  it("labels the next real submit after a focus report", async () => {
    const sessionId = "after-focus";
    const term = attach(sessionId);
    noteTurnInput(sessionId, "\x1b[O");
    await write(term, "こんにちは");
    noteTurnInput(sessionId, "こんにちは\r");
    const marks = getTurnMarkData(sessionId);
    expect(marks).toHaveLength(1);
    expect(marks[0]?.label).toBe("こんにちは");
  });

  it("joins a split DA sequence into the typed label", async () => {
    const sessionId = "split-da";
    const term = attach(sessionId);
    noteTurnInput(sessionId, "a\x1b[");
    noteTurnInput(sessionId, "?1;2cb");
    await write(term, "ab");
    noteTurnInput(sessionId, "\r");
    expect(getTurnMarkData(sessionId)).toHaveLength(1);
    expect(getTurnMarkData(sessionId)[0]?.label).toBe("ab");
  });

  it("counts a bracketed paste as a single turn", async () => {
    const sessionId = "paste";
    const term = attach(sessionId);
    await write(term, "一行目\r\n二行目");
    noteTurnInput(sessionId, "\x1b[200~一行目\r二行目\x1b[201~\r");
    const marks = getTurnMarkData(sessionId);
    expect(marks).toHaveLength(1);
    expect(marks[0]?.label).toBe("一行目 二行目");
  });

  it("clears marks when the session cache is evicted", async () => {
    const sessionId = "evict";
    const term = attach(sessionId);
    await write(term, "cached\r\n");
    __noteTurnSubmitUnverifiedForTests(sessionId, "will-evict", 1_000);
    expect(getTurnMarkData(sessionId)).toHaveLength(1);
    evictTerminalCache(sessionId);
    expect(terminalTurnMarks.has(sessionId)).toBe(false);
  });

  it("reanchors marks after reset and identical rewrite", async () => {
    const sessionId = "reanchor-same";
    const term = attach(sessionId, { cols: 20, rows: 8, scrollback: 50 });
    await write(term, "line-a\r\n");
    __noteTurnSubmitUnverifiedForTests(sessionId, "turn-a", 1_000);
    await write(term, "line-b\r\n");
    __noteTurnSubmitUnverifiedForTests(sessionId, "turn-b", 2_000);
    await write(term, "line-c\r\n");
    __noteTurnSubmitUnverifiedForTests(sessionId, "turn-c", 3_000);
    const before = getTurnMarkData(sessionId);
    expect(before).toHaveLength(3);
    const asTerm = term as unknown as Terminal;

    snapshotTurnMarksForReset(sessionId, asTerm);
    term.reset();
    await write(term, "line-a\r\n");
    await write(term, "line-b\r\n");
    await write(term, "line-c\r\n");
    reanchorTurnMarks(sessionId, asTerm);

    const after = getTurnMarkData(sessionId);
    expect(after.map((mark) => mark.label)).toEqual(before.map((mark) => mark.label));
    expect(after.map((mark) => mark.line)).toEqual(before.map((mark) => mark.line));
  });

  it("drops marks that fall outside the rewritten buffer", async () => {
    const sessionId = "reanchor-short";
    const term = attach(sessionId, { cols: 20, rows: 4, scrollback: 50 });
    await write(term, "keep-early\r\n");
    __noteTurnSubmitUnverifiedForTests(sessionId, "oldest-turn", 1_000);
    for (let index = 0; index < 20; index += 1) {
      await write(term, `fill-${index}\r\n`);
    }
    __noteTurnSubmitUnverifiedForTests(sessionId, "newest-turn", 2_000);
    expect(getTurnMarkData(sessionId).map((mark) => mark.label)).toEqual([
      "oldest-turn",
      "newest-turn",
    ]);
    const asTerm = term as unknown as Terminal;

    snapshotTurnMarksForReset(sessionId, asTerm);
    term.reset();
    await write(term, "x");
    reanchorTurnMarks(sessionId, asTerm);

    const after = getTurnMarkData(sessionId);
    expect(after.some((mark) => mark.label === "oldest-turn")).toBe(false);
  });

  it("is a no-op when reanchor runs without a snapshot", async () => {
    const sessionId = "reanchor-none";
    const term = attach(sessionId);
    await write(term, "plain\r\n");
    expect(() => reanchorTurnMarks(sessionId, term as unknown as Terminal)).not.toThrow();
    expect(getTurnMarkData(sessionId)).toEqual([]);
  });

  it("does not keep a reset snapshot after session eviction", async () => {
    const sessionId = "evict-snapshot";
    const term = attach(sessionId);
    await write(term, "cached\r\n");
    __noteTurnSubmitUnverifiedForTests(sessionId, "will-evict", 1_000);
    snapshotTurnMarksForReset(sessionId, term as unknown as Terminal);
    evictTerminalCache(sessionId);
    reanchorTurnMarks(sessionId, term as unknown as Terminal);
    expect(getTurnMarkData(sessionId)).toEqual([]);
    expect(terminalTurnMarks.has(sessionId)).toBe(false);
  });

  it("registers a restore-boundary turn after initial replay", async () => {
    const sessionId = "restore-boundary";
    const term = attach(sessionId);
    await write(term, "old history line 1\r\nold history line 2");
    noteRestoreBoundaryTurn(sessionId, 1_000);
    const marks = getTurnMarkData(sessionId);
    expect(marks).toHaveLength(1);
    expect(marks[0]?.label).toBe(RESTORE_BOUNDARY_LABEL);
  });

  it("round-trips persist snapshots through seed and reanchor", async () => {
    const sessionId = "persist-roundtrip";
    const term = attach(sessionId, { cols: 20, rows: 8, scrollback: 50 });
    await write(term, "line-a\r\n");
    __noteTurnSubmitUnverifiedForTests(sessionId, "turn-a", 1_000);
    await write(term, "line-b\r\n");
    __noteTurnSubmitUnverifiedForTests(sessionId, "turn-b", 2_000);
    await write(term, "line-c\r\n");
    __noteTurnSubmitUnverifiedForTests(sessionId, "turn-c", 3_000);
    const before = getTurnMarkData(sessionId);
    const persist = getTurnMarkPersistSnapshot(sessionId);
    expect(persist).toHaveLength(3);
    expect(persist?.map((mark) => mark.label)).toEqual(["turn-a", "turn-b", "turn-c"]);

    clearTurnMarks(sessionId);
    const asTerm = term as unknown as Terminal;
    term.reset();
    await write(term, "line-a\r\n");
    await write(term, "line-b\r\n");
    await write(term, "line-c\r\n");
    seedTurnMarkSnapshots(sessionId, persist);
    reanchorTurnMarks(sessionId, asTerm);

    const after = getTurnMarkData(sessionId);
    expect(after.map((mark) => mark.label)).toEqual(before.map((mark) => mark.label));
    expect(after.map((mark) => mark.line)).toEqual(before.map((mark) => mark.line));
  });

  it("caps persist snapshots to 100 marks and 80-character labels", () => {
    const snapshots = Array.from({ length: TURN_MARK_PERSIST_MAX + 5 }, (_, index) => ({
      label: `mark-${index}-${"x".repeat(TURN_MARK_PERSIST_LABEL_MAX)}`,
      at: index + 1,
      lines_from_bottom: index,
    }));
    const capped = capTurnMarkPersistSnapshots(snapshots);
    expect(capped).toHaveLength(TURN_MARK_PERSIST_MAX);
    expect(capped[0]?.label.startsWith("mark-5-")).toBe(true);
    expect(capped.every((mark) => mark.label.length <= TURN_MARK_PERSIST_LABEL_MAX)).toBe(true);
    expect(capped[capped.length - 1]?.lines_from_bottom).toBe(TURN_MARK_PERSIST_MAX + 4);
  });
});

describe("turn marks are only built from text that reached the screen", () => {
  const SECRET = "hunter2-Zq9!secret";

  async function typeEchoed(sessionId: string, term: HeadlessTerminal, text: string): Promise<void> {
    for (const char of text) {
      noteTurnInput(sessionId, char);
      await write(term, char);
    }
  }

  function persistedJson(sessionId: string): string {
    return JSON.stringify(getTurnMarkPersistSnapshot(sessionId) ?? []);
  }

  it("never keeps a password typed at a prompt that does not echo", async () => {
    const sessionId = "no-echo-typed";
    const term = attach(sessionId, { cols: 40, rows: 8 });
    await write(term, "user@host:~$ ssh example.test\r\nPassword: ");
    for (const char of SECRET) noteTurnInput(sessionId, char);
    noteTurnInput(sessionId, "\r");
    await write(term, "\r\nWelcome\r\n$ ");
    await settle();

    expect(getTurnMarkData(sessionId)).toHaveLength(0);
    expect(persistedJson(sessionId)).not.toContain("hunter2");
    expect(JSON.stringify([...terminalTurnMarks.values()].flat().map((mark) => mark.label))).not.toContain("hunter2");
  });

  it("never keeps a password pasted with its Enter into a prompt that does not echo", async () => {
    const sessionId = "no-echo-pasted";
    const term = attach(sessionId, { cols: 40, rows: 8 });
    await write(term, "[sudo] password for me: ");
    noteTurnInput(sessionId, `${SECRET}\r`);
    await write(term, "\r\nSorry, try again.\r\n[sudo] password for me: ");
    await settle();

    expect(getTurnMarkData(sessionId)).toHaveLength(0);
    expect(persistedJson(sessionId)).not.toContain("hunter2");
  });

  it("does not accept a short secret just because the prompt text contains it", async () => {
    const sessionId = "no-echo-short";
    const term = attach(sessionId, { cols: 40, rows: 8 });
    await write(term, "[sudo] password for me: ");
    for (const char of "pass") noteTurnInput(sessionId, char);
    noteTurnInput(sessionId, "\r");
    await write(term, "\r\n");
    await settle();

    expect(getTurnMarkData(sessionId)).toHaveLength(0);
  });

  it("forgets an unechoed submit once the echo wait is over", async () => {
    const sessionId = "no-echo-expiry";
    const term = attach(sessionId, { cols: 40, rows: 8 });
    await write(term, "Password: ");
    // xterm's write callback needs real timers, so fake them only around the wait.
    vi.useFakeTimers();
    noteTurnInput(sessionId, `${SECRET}\r`);
    await vi.advanceTimersByTimeAsync(4_000);
    vi.useRealTimers();
    // The same words showing up long after the turn must not revive the title.
    await write(term, `later output ${SECRET}\r\n`);

    expect(getTurnMarkData(sessionId)).toHaveLength(0);
    expect(persistedJson(sessionId)).not.toContain("hunter2");
  });

  it("still marks a command that was echoed while typing", async () => {
    const sessionId = "echoed-typed";
    const term = attach(sessionId, { cols: 40, rows: 8 });
    await write(term, "user@host:~$ ");
    await typeEchoed(sessionId, term, "git status");
    noteTurnInput(sessionId, "\r");

    const marks = getTurnMarkData(sessionId);
    expect(marks).toHaveLength(1);
    expect(marks[0]?.label).toBe("git status");
    expect(persistedJson(sessionId)).toContain("git status");
  });

  it("still marks a long echoed command that wrapped across rows", async () => {
    const sessionId = "echoed-wrapped";
    const term = attach(sessionId, { cols: 20, rows: 8 });
    await write(term, "$ ");
    await typeEchoed(sessionId, term, "echo one two three four five six");
    noteTurnInput(sessionId, "\r");

    expect(getTurnMarkData(sessionId).map((mark) => mark.label)).toEqual([
      "echo one two three four five six",
    ]);
  });

  it("marks a pasted command once its echo arrives after the Enter", async () => {
    const sessionId = "echoed-late";
    const term = attach(sessionId, { cols: 40, rows: 8 });
    await write(term, "$ ");
    noteTurnInput(sessionId, "ls -la\r");
    expect(getTurnMarkData(sessionId)).toHaveLength(0);
    await write(term, "ls -la");
    await settle();

    const marks = getTurnMarkData(sessionId);
    expect(marks).toHaveLength(1);
    expect(marks[0]?.label).toBe("ls -la");
    expect(marks[0]?.line).toBe(0);
  });

  it("marks an agent prompt whose caret is not on the typed line", async () => {
    const sessionId = "agent-box";
    const term = attach(sessionId, { cols: 40, rows: 10 });
    await write(term, "\u256d\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256e\r\n> fix the login bug\r\n\u2570\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u256f\r\n? for shortcuts");
    noteTurnInput(sessionId, "fix the login bug\r");

    expect(getTurnMarkData(sessionId).map((mark) => mark.label)).toEqual(["fix the login bug"]);
  });

  it("applies the same rule to text submitted by the app itself", async () => {
    const sessionId = "app-submit";
    const term = attach(sessionId, { cols: 40, rows: 8 });
    await write(term, "Password: ");
    noteTurnSubmit(sessionId, SECRET, 1_000);
    await write(term, "\r\n");
    await settle();

    expect(getTurnMarkData(sessionId)).toHaveLength(0);
  });
});
