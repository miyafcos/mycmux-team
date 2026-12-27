import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FINISHED_CHILD_WAIT_MS, finishedChildState, isFinishedChild } from "../../src/lib/finishedChildren";
import { isSeatHeld, readSeat, type Seat } from "../../src/lib/seat";

const contract: { now: number; cases: { name: string; seat: unknown }[] } = JSON.parse(
  readFileSync(new URL("../fixtures/seat_contract.json", import.meta.url), "utf8"),
);
const seatOf = (name: string): Seat => readSeat(contract.cases.find(item => item.name === name)!.seat)!;
const later = contract.now + 24 * 60 * 60_000;
const child = { delegatedByTabId: "parent-tab", delegatedByAgentSessionId: "parent-talk", agentKind: "codex" as const };

const ended = seatOf("finished child, not opened");
const endedAt = Math.max(ended.turn_ended_at!, ended.since ?? 0);
const withSeat = (change: Partial<Seat>): Seat => ({ ...ended, ...change });

describe("finished child", () => {
  it("takes only the seats whose reply ended with nothing left, from the shared contract", () => {
    const finished = contract.cases
      .filter(item => isFinishedChild(child, readSeat(item.seat), later))
      .map(item => item.name);
    expect(finished).toEqual([
      "finished, not opened", "finished, opened", "finished child, not opened", "marked as done", "asleep",
    ]);
  });

  it.each(contract.cases.map(item => item.name))("never takes a held seat: %s", name => {
    const seat = seatOf(name);
    if (isSeatHeld(seat)) expect(isFinishedChild(child, seat, later)).toBe(false);
  });

  it.each([
    ["claude", "finished"], ["claude-codex", "finished"], ["codex", "finished"], ["grok", "work_unknown"],
  ] as const)("judges a %s child as %s", (agentKind, state) => {
    expect(finishedChildState({ ...child, agentKind }, ended, later)).toBe(state);
  });

  it("waits three minutes after the reply ended", () => {
    expect(FINISHED_CHILD_WAIT_MS).toBe(180_000);
    expect(finishedChildState(child, ended, endedAt + FINISHED_CHILD_WAIT_MS - 1)).toBe("just_finished");
    expect(finishedChildState(child, ended, endedAt + FINISHED_CHILD_WAIT_MS)).toBe("finished");
  });

  it("counts the wait from the moment the seat became ended, when that is later", () => {
    const seat = withSeat({ since: endedAt + 60_000 });
    expect(finishedChildState(child, seat, endedAt + FINISHED_CHILD_WAIT_MS)).toBe("just_finished");
  });

  it("says when remaining work cannot be checked, and only once the wait is over", () => {
    const seat = withSeat({ work: { count: null, shown: null, kinds: [] } });
    expect(finishedChildState(child, seat, later)).toBe("work_unknown");
    expect(finishedChildState(child, seat, endedAt)).toBe("not_finished");
    expect(isFinishedChild(child, seat, later)).toBe(false);
  });

  it.each([
    ["no parent tab", { delegatedByTabId: undefined }],
    ["no parent conversation", { delegatedByAgentSessionId: undefined }],
    ["a tab a person asked for", { origin: { kind: "human" as const } }],
    ["no program", { agentKind: undefined }],
    ["another program", { agentKind: "gemini" as never }],
    ["a shell", { agentKind: "shell" as never }],
  ])("leaves out a tab with %s", (_name, change) => {
    expect(finishedChildState({ ...child, ...change }, ended, later)).toBe("not_finished");
  });

  it.each([
    ["no seat yet", null],
    ["no record of a reply ending", withSeat({ turn_ended_at: null })],
    ["a scheduled resume", withSeat({ scheduled: true })],
    ["children of its own still running", withSeat({ child_tabs: 1 })],
  ])("leaves out %s", (_name, seat) => {
    expect(finishedChildState(child, seat, later)).toBe("not_finished");
  });
});
