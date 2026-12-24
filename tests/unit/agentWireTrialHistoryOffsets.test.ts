import { expect, it } from "vitest";
import { combineTrialHistory, projectTrialHistoryWithEnds, type TrialHistoryPage } from "../../src/lib/trialHistory";

const row = (start: number, end: number, type: string, payload: object, timestamp?: string) =>
  ({ start: String(start), end: String(end), row: { type, payload, timestamp } });
const message = { type: "message", role: "assistant", content: "同じ文" };
const saved: TrialHistoryPage = {
  start: "8", records: [
    row(8, 120, "event_msg", { type: "task_started", turn_id: "a" }, "2026-12-20T00:00:01Z"),
    row(8509, 8718, "response_item", message),
    row(8801, 9021, "event_msg", { type: "task_complete", turn_id: "a" }, "2026-12-20T00:01:06Z"),
    row(9021, 9201, "turn_context", { turn_id: "b" }),
    row(9400, 9500, "response_item", message),
    row(9500, 9700, "event_msg", { type: "turn_aborted", turn_id: "b" }),
  ],
};

it("keeps original byte intervals through filtering, including repeated anonymous messages", () => {
  const { items, turnEnds, turnTimes } = projectTrialHistoryWithEnds([saved]);
  expect(items.map(item => [item.id, item.archiveEnd, item.turnId])).toEqual([
    ["history-8509", "8718", "a"], ["history-9400", "9500", "b"],
  ]);
  expect(turnEnds).toEqual({ a: "completed", b: "interrupted" });
  expect(turnTimes.a!.end - turnTimes.a!.start).toBe(65_000);
  expect(turnTimes.b).toBeUndefined();
  const live = { ...items[0]!, id: JSON.stringify(["a", "id"]), sequence: "13" };
  const merged = combineTrialHistory(items, [live], { fixedEnd: "9700", liveAfter: "13", subscriptionId: "sub",
    archiveMatches: [{ start: "8509", end: "8718", sequence: "13" }] }, "sub", false);
  expect(merged.map(item => item.id)).toEqual(["history-8509", "history-9400"]);
});

it("uses an explicit duration only when valid and never assigns a guessed time to an older turn", () => {
  const page = { start: "0", records: [
    row(0, 200, "event_msg", { type: "task_complete", turn_id: "a", duration_ms: 65000 }),
    row(200, 400, "event_msg", { type: "task_complete", turn_id: "b", duration_ms: -1 }),
  ] };
  const { turnTimes } = projectTrialHistoryWithEnds([page]);
  expect(turnTimes.a!.end - turnTimes.a!.start).toBe(65_000);
  expect(turnTimes.b).toBeUndefined();
});
