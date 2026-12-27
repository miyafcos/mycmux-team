import { describe, expect, it } from "vitest";
import contract from "../fixtures/seat_contract.json";
import { isSeatHeld, isSeatRunning, readSeat, SEAT_KINDS } from "../../src/lib/seat";
import { presentSeat, SEAT_SECTIONS, SEAT_SECTION_TITLES, seatHint, seatText } from "../../src/lib/seatPresentation";

// The clock parts of the texts are written for Japan; everywhere else only the rest is compared.
const inJapan = new Date(contract.now).getTimezoneOffset() === -540;
const withoutClock = (text: string) => text.replace(/(\d+\/\d+ )?\d+:\d\d/g, "時刻");

describe("seat contract", () => {
  it.each(contract.cases)("$name", ({ seat: raw, text, section, counted }) => {
    const seat = readSeat(raw)!;
    const shown = presentSeat(seat, contract.now);
    const words = seatText(shown);
    expect(inJapan ? words : withoutClock(words)).toBe(inJapan ? text : withoutClock(text));
    expect(shown.section).toBe(section);
    expect(shown.counted).toBe(counted);
  });

  it("covers every kind and every heading", () => {
    const kinds = new Set(contract.cases.map(({ seat }) => seat.kind));
    expect(SEAT_KINDS.filter((kind) => !kinds.has(kind))).toEqual([]);
    const sections = new Set(contract.cases.map(({ section }) => section));
    expect(SEAT_SECTIONS.filter((section) => !sections.has(section))).toEqual([]);
    expect(Object.values(SEAT_SECTION_TITLES).slice(0, 5)).toEqual(["要回答", "要確認", "作業中", "返答終了", "待機"]);
  });

  it("never counts a conversation that sits under a heading for no action", () => {
    for (const { seat: raw, section, counted } of contract.cases) {
      expect(counted, JSON.stringify(raw)).toBe(section === "needsAnswer");
    }
  });

  it("holds everything that runs, waits, stopped on the way or has work left", () => {
    const held = (name: string) => isSeatHeld(readSeat(contract.cases.find((entry) => entry.name === name)!.seat)!);
    expect(["working", "background", "approval", "failed reply", "cut off", "limit is lifted", "cannot be read",
      "finished, work left that is no longer shown"].map(held)).toEqual(Array(8).fill(true));
    expect(["finished, opened", "nothing asked yet", "CLI ended"].map(held)).toEqual([false, false, false]);
    expect(isSeatRunning(readSeat(contract.cases[1].seat)!)).toBe(true);
  });

  it("reads nothing out of a missing or broken value", () => {
    expect(readSeat(undefined)).toBeNull();
    expect(readSeat("ended")).toBeNull();
    const broken = readSeat({ kind: 7, work: { shown: "2" }, since: -1, ask: [] })!;
    expect(broken).toMatchObject({ kind: "unknown", since: null, ask: null, work: { count: null, shown: null, kinds: [] } });
  });

  it("gives the same recovery hint when the scheduled start was not taken up", () => {
    const seat = readSeat(contract.cases.find(({ name }) => name === "result not taken up")!.seat)!;
    expect(seatHint({ ...seat, error_reason: "schedule_not_taken" })).toBe("処理の結果を受け取れずに止まっています。文を送ると続きます");
  });

  it("tells how to go on after a stop", () => {
    const taken = readSeat(contract.cases.find(({ name }) => name === "result not taken up")!.seat)!;
    expect(seatHint(taken)).toBe("処理の結果を受け取れずに止まっています。文を送ると続きます");
    expect(seatHint(readSeat(contract.cases[0].seat)!)).toBeNull();
  });
});
