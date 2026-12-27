import { describe, expect, it } from "vitest";
import { liveTailStateLine } from "../../src/lib/liveTail/stateLine";
import { restartSeatWaitForTests, SEAT_WAIT_MS } from "../../src/lib/seatPresentation";
import { sampleSeat } from "../helpers/sampleSeat";

const now = 1_800_000_000_000;

describe("live-tail state line", () => {
  it.each([
    ["needs_answer", {}, "要回答", "waiting", "要回答"],
    ["error", {}, "エラー", "stopped", "エラー"],
    ["limit", {}, "利用上限", "stopped", "利用上限"],
    ["limit", { needs_you: false }, "利用上限", "neutral", "利用上限"],
    ["working", { turn_started_at: now - 180_000 }, "作業中 · 3分", "progress", null],
    ["ended", { turn_ended_at: now - 720_000 }, "返答終了 · 12分前", "neutral", null],
    ["idle", {}, "待機", "neutral", null],
    ["working", { done_marked: true }, "完了", "neutral", null],
    ["working", { dormant: true }, "休止", "neutral", null],
  ] as const)("says what the %s seat says: %o", (kind, over, text, tone, badge) => {
    expect(liveTailStateLine(sampleSeat(kind, over), now)).toMatchObject({ text, tone, badge });
  });

  it("waits for the first value before saying the state cannot be read", () => {
    restartSeatWaitForTests(now);
    expect(liveTailStateLine(undefined, now)).toBeNull();
    restartSeatWaitForTests(now - SEAT_WAIT_MS);
    expect(liveTailStateLine(undefined, now)?.text).toBe("状態確認不能");
  });
});
