import { describe, expect, it } from "vitest";
import { foldConversationTurns, type TurnItem } from "../../src/lib/conversationTurns";

const user = (id: string, at: number | null = null): TurnItem => ({ id, kind: "user", at });
const agent = (id: string, turnEnd?: boolean, at: number | null = null): TurnItem => ({ id, kind: "agent", at, turnEnd });
const other = (id: string): TurnItem => ({ id, kind: "other", at: null });
const fold = (items: TurnItem[], active = false, startLoaded = true) => foldConversationTurns(items, { startLoaded, active });
const shape = (items: TurnItem[], active = false) => fold(items, active).map(turn => [turn.head, turn.folded]);

describe("foldConversationTurns", () => {
  it("cuts an exchange after each reply that handed back", () => {
    const items = [user("u1"), agent("a", false), other("t"), agent("b", true), agent("c", false), agent("d", true), user("u2"), agent("e", true)];
    expect(shape(items)).toEqual([["b", ["a"]], ["d", ["c"]], ["e", []]]);
  });

  it("never folds a reply that handed back", () => {
    expect(shape([user("u"), agent("a", true), agent("b", true)])).toEqual([["a", []], ["b", []]]);
  });

  it("leaves the unfinished tail in view while the AI is on it", () => {
    const items = [user("u"), agent("a", false), agent("b", true), agent("c", false), agent("d", false)];
    expect(shape(items, true)).toEqual([["b", ["a"]]]);
    expect(shape(items)).toEqual([["b", ["a"]], ["d", ["c"]]]);
  });

  it("folds an unfinished exchange once the next message came, even while the AI works", () => {
    const items = [user("u1"), agent("a", false), agent("b", false), user("u2")];
    expect(shape(items, true)).toEqual([["b", ["a"]]]);
    expect(shape([...items, agent("c", false)], true)).toEqual([["b", ["a"]]]);
  });

  it("takes the last reply for the end when nothing in the exchange is marked", () => {
    const items = [user("u1"), agent("a"), agent("b"), user("u2"), agent("c"), agent("d")];
    expect(shape(items)).toEqual([["b", ["a"]], ["d", ["c"]]]);
    expect(shape(items, true)).toEqual([["b", ["a"]]]);
  });

  it("does not fold an unmarked reply among marked ones", () => {
    expect(shape([user("u"), agent("a", false), agent("b"), agent("c", false), agent("d", true)])).toEqual([["d", ["a", "c"]]]);
    expect(shape([user("u"), agent("a"), agent("b", false), agent("c")])).toEqual([["c", ["b"]]]);
  });

  it("times only the first segment, from the last of the messages in a row", () => {
    const items = [user("u1", 1_000), other("t"), user("u2", 5_000), agent("a", false, 6_000), agent("b", true, 250_000), agent("c", true, 900_000)];
    expect(fold(items).map(turn => turn.durationMs)).toEqual([245_000, null]);
  });

  it("gives no time when a clock is missing or runs backwards", () => {
    for (const [from, to] of [[null, 2_000], [1_000, null], [3_000, 2_000]] as const) {
      expect(fold([user("u", from), agent("a", true, to)])[0].durationMs).toBeNull();
    }
    expect(fold([agent("a", true, 2_000)])[0]).toMatchObject({ durationMs: null, partial: false });
  });

  it("marks only the first segment of an exchange whose start is not loaded", () => {
    const items = [agent("a", false, 1_000), agent("b", true, 2_000), agent("c", true, 3_000), user("u", 4_000), agent("d", true, 5_000)];
    expect(fold(items, false, false).map(turn => [turn.head, turn.partial, turn.durationMs]))
      .toEqual([["b", true, null], ["c", false, null], ["d", false, 1_000]]);
    expect(fold([user("u", 1_000), agent("a", true, 2_000)], false, false)[0]).toMatchObject({ partial: false, durationMs: 1_000 });
  });

  it("makes nothing of an exchange without a reply", () => {
    expect(fold([user("u1"), other("t"), user("u2")])).toEqual([]);
    expect(fold([other("t")])).toEqual([]);
    expect(shape([user("u1"), other("t"), user("u2"), agent("a", true), other("t2")])).toEqual([["a", []]]);
  });

  it("keeps each turn the same when older pages are read in", () => {
    const items = [
      user("u1", 1_000), agent("a", false, 2_000), agent("b", true, 3_000), agent("c", false, 4_000), agent("d", true, 5_000),
      user("u2", 6_000), agent("e", undefined, 7_000), agent("f", undefined, 8_000),
      user("u3", 9_000), agent("g", false, 10_000), agent("h", true, 11_000),
    ];
    const whole = fold(items);
    for (let start = 1; start < items.length; start++) {
      for (const turn of fold(items.slice(start), false, false).filter(found => !found.partial)) {
        expect(turn).toEqual(whole.find(found => found.head === turn.head));
      }
    }
  });
});
