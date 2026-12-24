import { describe, expect, it } from "vitest";

import { DAY_OFFSET_MIN, formatBucketLabel, type RhythmSlot, type SeriesBucket, type SeriesGroup } from "../../src/lib/ailog";
import type { PivotAxis } from "../../src/lib/ailog";
import { NEUTRAL_COLOR, SERIES_TOP_N, modelPaint } from "../../src/components/ailog/modelColors";
import { modelTablePaint } from "../../src/components/ailog/UsageModelTable";
import {
  DAY_MS,
  OTHER_GROUP,
  UNKNOWN_GROUP,
  USAGE_AXES,
  activeDayRatio,
  buildUsageModel,
  decomposeCostChange,
  formatMetric,
  groupByLabel,
  groupLabel,
  isStackable,
  layoutStack,
  metricValue,
  offsetLabel,
  peakSlot,
  slotBars,
  valueAxisTicks,
} from "../../src/components/ailog/usageModel";

const OFFSET_MS = DAY_OFFSET_MIN * 60_000;
/** Local midnight opening 2026-08-13 (15:00Z on the 12th). */
const AUG13 = Date.UTC(2026, 7, 13) - OFFSET_MS;

function group(name: string, over: Partial<SeriesGroup> = {}): SeriesGroup {
  return {
    group: name,
    turns: 1,
    sessions: 1,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: 0,
    ...over,
  };
}

function bucket(day: number, groups: SeriesGroup[], over: Partial<SeriesBucket> = {}): SeriesBucket {
  return {
    bucket: day,
    turns: groups.reduce((sum, entry) => sum + entry.turns, 0),
    sessions: groups.reduce((sum, entry) => sum + entry.sessions, 0),
    costUsd: groups.reduce((sum, entry) => sum + entry.costUsd, 0),
    groups,
    ...over,
  };
}

describe("usage metrics", () => {
  const row = group("opus-5", {
    input: 100,
    output: 20,
    cacheRead: 900,
    cacheWrite: 40,
    turns: 7,
    sessions: 3,
  });

  it("counts fresh input and output for the io metric", () => {
    expect(metricValue(row, "ioTokens")).toBe(120);
  });

  it("adds cache traffic for the total metric and never adds reasoning", () => {
    // 100 + 20 + 900 + 40. `SeriesGroup` carries no reasoning field precisely
    // so that this sum cannot double-count tokens already inside `output`.
    expect(metricValue(row, "totalTokens")).toBe(1060);
    expect(Object.keys(row)).not.toContain("reasoning");
  });

  it("passes turn and session counts through untouched", () => {
    expect(metricValue(row, "turns")).toBe(7);
    expect(metricValue(row, "sessions")).toBe(3);
  });

  it("refuses to stack session counts", () => {
    // One session spanning three models is counted under each, so per-group
    // sums exceed the day's own session total.
    expect(isStackable("sessions")).toBe(false);
    expect(isStackable("turns")).toBe(true);
    expect(isStackable("ioTokens")).toBe(true);
    expect(isStackable("totalTokens")).toBe(true);
    expect(isStackable("costUsd")).toBe(true);
  });

  it("reads costUsd off the group and formats it as yen", () => {
    expect(metricValue(row, "costUsd")).toBe(0);
    expect(metricValue(group("priced", { costUsd: 12.3 }), "costUsd")).toBe(12.3);
    expect(formatMetric(12.3, "costUsd")).toBe("¥1,845");
  });
});

describe("cost-change decomposition", () => {
  it.each([
    [30, 20, 10, 10],
    [10, 10, 30, 20],
    [20, 20, 10, 10],
    [20, 10, 10, 10],
  ])("adds the three effects back to the exact cost change", (costNow, requestsNow, costPrev, requestsPrev) => {
    const result = decomposeCostChange(costNow, requestsNow, costPrev, requestsPrev);
    expect(result).not.toBeNull();
    expect(result!.volumeEffect + result!.rateEffect + result!.interaction).toBeCloseTo(result!.totalDelta, 12);
  });

  it("refuses a prior period without requests", () => {
    expect(decomposeCostChange(20, 10, 0, 0)).toBeNull();
  });
});

describe("value axis ticks", () => {
  it("is zero-safe, monotonic, bounded, and rounded to readable values", () => {
    expect(valueAxisTicks(0)).toEqual([0]);
    const ticks = valueAxisTicks(1_234_567);
    expect(ticks).toEqual([0, 600_000, 1_200_000]);
    expect(ticks.every((tick, index) => index === 0 || tick > ticks[index - 1])).toBe(true);
    expect(ticks.at(-1)).toBeLessThanOrEqual(1_234_567);
  });
});

describe("daily stack", () => {
  it("keeps a day per calendar slot, including quiet ones", () => {
    const model = buildUsageModel(
      [
        bucket(AUG13, [group("a", { input: 10 })]),
        // Nothing on the 14th.
        bucket(AUG13 + 2 * DAY_MS, [group("a", { input: 30 })]),
      ],
      "ioTokens",
    );

    expect(model.days.map((day) => day.label)).toEqual([
      "8/13",
      "8/14",
      "8/15",
    ]);
    expect(model.days.map((day) => day.present)).toEqual([true, false, true]);
    expect(model.days[1].total).toBe(0);
    expect(model.days[1].slices).toEqual([]);
  });

  it("labels day buckets in the bucketing timezone", () => {
    const model = buildUsageModel([bucket(AUG13, [group("a", { input: 1 })])], "ioTokens");
    expect(model.days[0].label).toBe("8/13");
    // The same instant is still the 12th in UTC, which is what the old
    // bucketing displayed.
    expect(new Date(AUG13).getUTCDate()).toBe(12);
  });

  it("folds everything past topN into one band without losing the total", () => {
    const groups = Array.from({ length: 10 }, (_, index) =>
      group(`m${index}`, { input: 100 - index }),
    );
    const model = buildUsageModel([bucket(AUG13, groups)], "ioTokens", 8);

    expect(model.legend).toHaveLength(9);
    expect(model.legend[8].group).toBe(OTHER_GROUP);
    expect(model.foldedCount).toBe(2);
    const expected = groups.reduce((sum, entry) => sum + entry.input, 0);
    expect(model.periodTotal).toBe(expected);
    expect(model.days[0].total).toBe(expected);
  });

  it("gives a model the same colour on every day, and greys the unknown band", () => {
    const model = buildUsageModel(
      [
        bucket(AUG13, [group("claude-opus-5", { input: 50 }), group(UNKNOWN_GROUP, { input: 5 })]),
        bucket(AUG13 + DAY_MS, [group("gpt-5.6-terra", { input: 40 }), group("claude-opus-5", { input: 10 })]),
      ],
      "ioTokens",
    );

    const colourOf = (dayIndex: number, name: string) =>
      model.days[dayIndex].slices.find((slice) => slice.group === name)?.color;
    expect(colourOf(0, "claude-opus-5")).toBe(colourOf(1, "claude-opus-5"));
    expect(colourOf(0, UNKNOWN_GROUP)).toBe(NEUTRAL_COLOR);
    expect(groupLabel(UNKNOWN_GROUP)).toBe("ログにモデル名なし");
    expect(groupLabel(OTHER_GROUP)).toBe("下位まとめ");
    expect(groupLabel("opus-5")).toBe("opus-5");
  });

  it("keeps a model colour when its period rank changes", () => {
    const highest = buildUsageModel(
      [bucket(AUG13, [group("claude-opus-5", { input: 300 }), group("gpt-5.6-terra", { input: 200 }), group("gpt-5.6-luna", { input: 100 })])],
      "ioTokens",
      3,
    );
    const lowest = buildUsageModel(
      [bucket(AUG13, [group("claude-opus-5", { input: 100 }), group("gpt-5.6-terra", { input: 200 }), group("gpt-5.6-luna", { input: 300 })])],
      "ioTokens",
      3,
    );
    const legendColor = (model: ReturnType<typeof buildUsageModel>, name: string) =>
      model.legend.find((entry) => entry.group === name)?.color;

    expect(legendColor(highest, "claude-opus-5")).toBe(legendColor(lowest, "claude-opus-5"));
  });

  it("keeps a model colour across ranges, metrics, and bucket input order", () => {
    const buckets = [
      bucket(AUG13, [group("claude-opus-5", { input: 100, costUsd: 1 }), group("gpt-5.6-terra", { input: 200, costUsd: 5 })]),
      bucket(AUG13 + DAY_MS, [group("claude-opus-5", { input: 10, costUsd: 9 }), group("gpt-5.6-terra", { input: 300, costUsd: 1 })]),
    ];
    const legendColor = (model: ReturnType<typeof buildUsageModel>) =>
      model.legend.find((entry) => entry.group === "claude-opus-5")?.color;

    const fullRange = buildUsageModel(buckets, "ioTokens", 2);
    const shortRange = buildUsageModel([buckets[0]], "ioTokens", 2);
    const cost = buildUsageModel(buckets, "costUsd", 2);
    const reversed = buildUsageModel([...buckets].reverse(), "ioTokens", 2);
    expect(legendColor(fullRange)).toBe(legendColor(shortRange));
    expect(legendColor(fullRange)).toBe(legendColor(cost));
    expect(legendColor(fullRange)).toBe(legendColor(reversed));
  });

  it("uses the same colour for raw and family model axes", () => {
    const raw = buildUsageModel(
      [bucket(AUG13, [group("claude-opus-5", { input: 1 })])],
      "ioTokens",
      undefined,
      "day",
      "model_raw",
    );
    const family = buildUsageModel(
      [bucket(AUG13, [group("opus-5", { input: 1 })])],
      "ioTokens",
      undefined,
      "day",
      "model",
    );

    expect(raw.legend.find((entry) => entry.group === "claude-opus-5")?.color)
      .toBe(family.legend.find((entry) => entry.group === "opus-5")?.color);
  });

  it("shares a model paint across the detail, chart legend, and model table", () => {
    const model = buildUsageModel(
      [bucket(AUG13, [group("claude-opus-5", { input: 1 })])],
      "ioTokens",
      undefined,
      "day",
      "model_raw",
    );
    const paint = modelPaint("claude-opus-5");

    expect(model.legend.find((entry) => entry.group === "claude-opus-5")).toMatchObject(paint);
    expect(modelTablePaint("claude-opus-5", "model_raw")).toEqual(paint);
  });

  it("stacks a day's slices to the height of the busiest day", () => {
    const model = buildUsageModel(
      [
        bucket(AUG13, [group("a", { input: 60 }), group("b", { input: 40 })]),
        bucket(AUG13 + DAY_MS, [group("a", { input: 50 })]),
      ],
      "ioTokens",
    );

    const tall = layoutStack(model.days[0], model.max, "absolute");
    expect(tall.map((rect) => rect.height)).toEqual([0.6, 0.4]);
    expect(tall[0].offset).toBe(0);
    expect(tall[1].offset).toBeCloseTo(0.6, 10);

    const short = layoutStack(model.days[1], model.max, "absolute");
    expect(short[0].height).toBeCloseTo(0.5, 10);
  });

  it("propagates tone from a slice to its stack rect", () => {
    const model = buildUsageModel(
      [bucket(AUG13, [group("claude-opus-5-6", { input: 1 })])],
      "ioTokens",
    );
    const [rect] = layoutStack(model.days[0], model.max, "absolute");

    expect(rect.tone).toBe(model.days[0].slices[0].tone);
    expect(rect.tone).toBe("solid");
  });

  it("fills the height in share mode and stays empty on a silent day", () => {
    const model = buildUsageModel(
      [
        bucket(AUG13, [group("a", { input: 1 }), group("b", { input: 3 })]),
        bucket(AUG13 + 2 * DAY_MS, [group("a", { input: 10 })]),
      ],
      "ioTokens",
    );

    const shares = layoutStack(model.days[0], model.max, "share");
    expect(shares.reduce((sum, rect) => sum + rect.height, 0)).toBeCloseTo(1, 10);
    expect(shares.every((rect) => Number.isFinite(rect.height))).toBe(true);

    const quiet = layoutStack(model.days[1], model.max, "share");
    expect(quiet).toEqual([]);
  });

  it("returns an empty model rather than throwing on no data", () => {
    const model = buildUsageModel([], "totalTokens");
    expect(model.days).toEqual([]);
    expect(model.legend).toEqual([]);
    expect(model.max).toBe(0);
    expect(model.periodTotal).toBe(0);
    expect(layoutStack({ bucket: 0, label: "", total: 0, sessions: 0, costUsd: 0, slices: [], present: false }, 0, "absolute")).toEqual([]);
  });

  it("carries the day-level session count, not the sum of its groups", () => {
    // Two models, one shared session: the day total must stay 1.
    const model = buildUsageModel(
      [bucket(AUG13, [group("a", { sessions: 1 }), group("b", { sessions: 1 })], { sessions: 1 })],
      "ioTokens",
    );
    expect(model.days[0].sessions).toBe(1);
  });
});

describe("rhythm", () => {
  const slots = (values: number[]): RhythmSlot[] =>
    values.map((value, index) => ({ slot: index, turns: value, io: value * 2, total: value * 3 }));

  it("scales bars against the busiest slot", () => {
    const bars = slotBars(slots([0, 5, 10, 0]), "turns", "hour");
    expect(bars.map((bar) => bar.ratio)).toEqual([0, 0.5, 1, 0]);
    expect(bars.map((bar) => bar.label)).toEqual(["0時", "1時", "2時", "3時"]);
  });

  it("reads the metric the caller selected", () => {
    const bars = slotBars(slots([1, 2]), "totalTokens", "hour");
    expect(bars.map((bar) => bar.value)).toEqual([3, 6]);
  });

  it("names weekdays with Sunday first", () => {
    const bars = slotBars(slots([0, 0, 0, 0, 1, 0, 0]), "turns", "weekday");
    expect(bars.map((bar) => bar.label)).toEqual(["日", "月", "火", "水", "木", "金", "土"]);
    expect(peakSlot(bars)?.label).toBe("木");
  });

  it("reports no peak when nothing was recorded", () => {
    expect(peakSlot(slotBars(slots([0, 0, 0]), "turns", "hour"))).toBeNull();
  });

  it("states the offset the hour axis is measured in", () => {
    expect(offsetLabel(540)).toBe("+09:00");
    expect(offsetLabel(0)).toBe("+00:00");
    expect(offsetLabel(-330)).toBe("-05:30");
  });

  it("never divides by a zero span", () => {
    expect(activeDayRatio(155, 161)).toBeCloseTo(0.9627, 4);
    expect(activeDayRatio(0, 0)).toBe(0);
  });
});

describe("week and month buckets", () => {
  const week1 = AUG13;
  const week2 = AUG13 + 7 * DAY_MS;
  const week3 = AUG13 + 14 * DAY_MS;

  it("emits one row per week, not a day tick for each calendar day", () => {
    const model = buildUsageModel(
      [
        bucket(week1, [group("a", { input: 10 })]),
        bucket(week2, [group("a", { input: 20 })]),
        bucket(week3, [group("a", { input: 30 })]),
      ],
      "ioTokens",
      undefined,
      "week",
    );
    expect(model.days).toHaveLength(3);
    expect(model.days.map((row) => row.present)).toEqual([true, true, true]);
    expect(model.days.map((row) => row.bucket)).toEqual([week1, week2, week3]);
  });

  it("zero-fills a missing middle week", () => {
    const model = buildUsageModel(
      [
        bucket(week1, [group("a", { input: 10 })]),
        bucket(week3, [group("a", { input: 30 })]),
      ],
      "ioTokens",
      undefined,
      "week",
    );
    expect(model.days).toHaveLength(3);
    expect(model.days.map((row) => row.present)).toEqual([true, false, true]);
    expect(model.days[1].bucket).toBe(week2);
    expect(model.days[1].total).toBe(0);
    expect(model.days[1].slices).toEqual([]);
  });

  it("keeps 31 January and 1 February on separate month rows", () => {
    const jan31 = Date.UTC(2026, 0, 31) - OFFSET_MS;
    const feb1 = Date.UTC(2026, 1, 1) - OFFSET_MS;
    const model = buildUsageModel(
      [
        bucket(jan31, [group("a", { input: 4 })]),
        bucket(feb1, [group("a", { input: 5 })]),
      ],
      "ioTokens",
      undefined,
      "month",
    );
    expect(model.days).toHaveLength(2);
    expect(model.days.map((row) => row.label)).toEqual(["2026-01", "2026-02"]);
    expect(model.days.map((row) => row.present)).toEqual([true, true]);
    expect(model.days[0].total).toBe(4);
    expect(model.days[1].total).toBe(5);
  });
});

describe("formatBucketLabel", () => {
  it("formats day, week, and month starts", () => {
    expect(formatBucketLabel(AUG13, "day")).toBe("8/13");
    expect(formatBucketLabel(AUG13, "week")).toBe("8/13週");
    expect(formatBucketLabel(AUG13, "month")).toBe("2026-08");
  });
});

describe("groupByLabel", () => {
  it("names every series axis the UI can send", () => {
    expect(groupByLabel("provider")).toBe("会社");
    expect(groupByLabel("model")).toBe("シリーズ");
    expect(groupByLabel("model_raw")).toBe("モデル");
    expect(groupByLabel("project")).toBe("案件");
    expect(groupByLabel("kind")).toBe("CLI");
    expect(groupByLabel("effort")).toBe("推論の深さ");
  });

  it("applies kind and effort display rules", () => {
    expect(groupLabel("claude", "kind")).toBe("Claude Code");
    expect(groupLabel("codex", "kind")).toBe("Codex");
    expect(groupLabel("(none)", "effort")).toBe("未指定");
    expect(groupLabel("xhigh", "effort")).toBe("xhigh");
    expect(groupLabel("mycmux", "project")).toBe("mycmux");
    expect(groupLabel("xai", "provider")).toBe("xAI");
    expect(groupLabel("other", "provider")).toBe("その他の会社");
  });

  it("covers every PivotAxis value", () => {
    const expected: PivotAxis[] = ["provider", "model", "model_raw", "project", "kind", "effort", "origin"];
    expect(new Set(USAGE_AXES.map((axis) => axis.value))).toEqual(new Set(expected));
  });
});

describe("series paint and folding", () => {
  it("keeps the configured top-series limit", () => {
    expect(SERIES_TOP_N).toBe(10);
  });

  it("records the 11th series name in foldedGroups", () => {
    const groups = Array.from({ length: 11 }, (_, index) =>
      group(`m${index}`, { input: 110 - index }),
    );
    const model = buildUsageModel([bucket(AUG13, groups)], "ioTokens");
    expect(model.foldedGroups).toContain("m10");
  });

  it("keeps gpt-5.6-luna in the legend when it is 10th by total tokens", () => {
    const names = [
      "gpt-5.6-sol",
      "claude-fable-5",
      "claude-opus-5",
      "gpt-5.5",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "gpt-5.6-terra",
      "claude-opus-4-8",
      "gpt-5.4",
      "gpt-5.6-luna",
    ];
    const groups = names.map((name, index) => group(name, { input: 1000 - index * 10 }));
    const model = buildUsageModel([bucket(AUG13, groups)], "totalTokens");
    expect(model.legend.map((entry) => entry.group)).toContain("gpt-5.6-luna");
    expect(model.foldedGroups).not.toContain("gpt-5.6-luna");
  });
});
