/**
 * Volume stacked by group, one bar per day / week / month bucket.
 *
 * Plain SVG rectangles driven by `usageModel.layoutStack`, so the geometry is
 * testable without a renderer. Buckets with no activity are drawn as empty slots
 * rather than skipped: a quiet week has to look like a quiet week.
 */

import { useState } from "react";

import { useElementWidth } from "../../hooks/useElementWidth";
import { formatMoney, type PriceCoverage, type SeriesGroupBy, type UsageBucket } from "../../lib/ailog";
import {
  OTHER_GROUP,
  USAGE_METRICS,
  bucketNoun,
  costCoverageLabel,
  formatMetricFull,
  groupByLabel,
  groupLabel,
  layoutStack,
  metricUnit,
  formatMetric,
  type UsageMetric,
  type UsageModel,
  valueAxisTicks,
} from "./usageModel";
import { ChartHatchDefs, Num, noteStyle, paintFill, paintSwatchBackground } from "./ui";

const HEIGHT = 168;
const GAP = 2;
const DAILY_DATE_FORMATTER = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" });

export function UsageBucketChart({
  model,
  metric,
  mode,
  highlight,
  onHighlight,
  onPickDay,
  onSelectDay,
  onOpenDigest,
  digestLinkLabel = "日別まとめへ",
  groupBy,
  bucket,
  priceCoverage,
  selectedDay,
}: {
  model: UsageModel;
  metric: UsageMetric;
  mode: "absolute" | "share";
  highlight: string | null;
  onHighlight: (group: string | null) => void;
  onPickDay?: (day: number) => void;
  onSelectDay?: (day: number) => void;
  onOpenDigest?: (day: number) => void;
  digestLinkLabel?: string;
  groupBy: SeriesGroupBy;
  bucket: UsageBucket;
  priceCoverage?: PriceCoverage;
  selectedDay?: number | null;
}) {
  const { ref: widthRef, width: measured } = useElementWidth();
  const [selectedBucket, setSelectedBucket] = useState<number | null>(null);
  if (model.days.length === 0) {
    return <div style={noteStyle}>この期間の記録がありません。期間を広げるか、記録を取り込み直してください。</div>;
  }

  const activeBucket = selectedDay === undefined ? selectedBucket : selectedDay;
  const width = measured > 0 ? measured : 760;
  const slot = width / model.days.length;
  const barWidth = Math.max(1, Math.min(28, slot - GAP));
  const unit = bucketNoun(bucket);
  const costNote = metric === "costUsd" && priceCoverage ? costCoverageLabel(priceCoverage) : null;
  const ticks = (mode === "share" ? [0, 0.5, 1] : valueAxisTicks(model.max)).map(tick => ({
    tick,
    y: HEIGHT * (1 - (mode === "share" ? tick : model.max > 0 ? tick / model.max : 0)),
    label: mode === "share" ? `${Math.round(tick * 100)}%` : formatMetric(tick, metric),
  }));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      <div style={{ display: "grid", gridTemplateColumns: "max-content minmax(0, 1fr)", columnGap: 4 }}>
        <div style={{ display: "grid", placeItems: "start end", whiteSpace: "nowrap", color: "var(--cmux-text-tertiary)", fontSize: "var(--cmux-font-size-xs)" }}>
          {ticks.map(({ tick, y, label }) => (
            <span key={tick} style={{ gridArea: "1 / 1", transform: `translateY(calc(${y}px - 50%))` }}>{label}</span>
          ))}
        </div>
        <div ref={widthRef} style={{ minWidth: 0 }}>
        <svg
          viewBox={`0 0 ${width} ${HEIGHT + 24}`}
          role="group"
          aria-label={`${unit}別の${USAGE_METRICS.find((entry) => entry.id === metric)?.label ?? "集計"}。各棒はボタンとして選べます。`}
          style={{ display: "block", width: "100%", height: HEIGHT + 24 }}
        >
          <ChartHatchDefs paints={[...model.legend, ...model.days.flatMap((row) => row.slices)]} />
          {ticks.map(({ tick, y }) => (
            <line key={tick} x1={0} x2={width} y1={y} y2={y} stroke="var(--cmux-border-hairline)" pointerEvents="none" />
          ))}
          {model.days.map((row, index) => {
            const x = index * slot;
            const rects = layoutStack(row, model.max, mode);
            const dateLabel = bucket === "day" ? DAILY_DATE_FORMATTER.format(row.bucket) : row.label;
            const tooltip = [
              dateLabel,
              `合計 ${formatMetricFull(row.total, metric)}`,
              ...rects.map((rect) => `${groupLabel(rect.group, groupBy)} ${formatMetricFull(rect.value, metric)}`),
              `セッション ${row.sessions}`,
              `コスト相当 ${formatMoney(row.costUsd)}`,
            ].join("\n");
            return (
              <g key={row.bucket}>
                <rect
                  x={x}
                  y={0}
                  width={barWidth}
                  height={HEIGHT}
                  fill="transparent"
                  pointerEvents="none"
                >
                  <title>{tooltip}</title>
                </rect>
                {rects.map((rect) => {
                  const height = rect.height * HEIGHT;
                  const y = HEIGHT - (rect.offset + rect.height) * HEIGHT;
                  const dimmed = highlight !== null && highlight !== rect.group;
                  return (
                    <rect
                      key={`${row.bucket}:${rect.group}`}
                      x={x}
                      y={y}
                      width={barWidth}
                      height={Math.max(height, height > 0 ? 1 : 0)}
                      fill={paintFill(rect)}
                      opacity={dimmed ? 0.22 : 1}
                      pointerEvents="none"
                    />
                  );
                })}
                {index === 0 || index === model.days.length - 1 || index % Math.max(1, Math.ceil(model.days.length / 7)) === 0 ? <text x={index === 0 ? 0 : x + barWidth / 2} y={HEIGHT + 18} textAnchor={index === 0 ? "start" : index === model.days.length - 1 ? "end" : "middle"} fill="var(--cmux-text-secondary)" fontSize="var(--cmux-font-size-xs)">{row.label}</text> : null}
                {onPickDay ? (
                  <foreignObject x={x} y={0} width={barWidth} height={HEIGHT}>
                    <button
                      type="button"
                      data-daily-index={index}
                      data-usage-day={row.bucket}
                      tabIndex={activeBucket === row.bucket || (activeBucket === null && index === model.days.length - 1) ? 0 : -1}
                      onKeyDown={event => {
                        const target = event.key === "Home" ? 0 : event.key === "End" ? model.days.length - 1 : event.key === "ArrowRight" ? Math.min(model.days.length - 1, index + 1) : event.key === "ArrowLeft" ? Math.max(0, index - 1) : -1;
                        if (target < 0) return;
                        event.preventDefault();
                        setSelectedBucket(model.days[target].bucket);
                        (onSelectDay ?? onPickDay)(model.days[target].bucket);
                        event.currentTarget.closest("svg")?.querySelector<HTMLButtonElement>('[data-daily-index="' + target + '"]')?.focus();
                      }}
                      aria-label={`${dateLabel}を選ぶ。${tooltip.replaceAll("\n", "、")}`}
                      aria-pressed={activeBucket === row.bucket}
                      title={tooltip}
                      onClick={() => { setSelectedBucket(row.bucket); onPickDay(row.bucket); }}
                      style={{ width: "100%", height: "100%", padding: 0, border: 0, background: "transparent", color: "transparent", cursor: "pointer" }}
                    >{row.label}</button>
                  </foreignObject>
                ) : null}
              </g>
            );
          })}
        </svg>
        </div>
      </div>

      {selectedBucket !== null && onOpenDigest ? <button type="button" onClick={() => onOpenDigest(selectedBucket)} style={{ alignSelf: "flex-start", border: "1px solid var(--cmux-border)", borderRadius: 5, background: "var(--cmux-hover)", color: "var(--cmux-text)", padding: "3px 9px", fontSize: "var(--cmux-font-size-xs)", cursor: "pointer" }}>{digestLinkLabel}</button> : null}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <span data-usage-grouping style={noteStyle}>{groupByLabel(groupBy)}ごと</span>
        {model.legend.map((entry) => {
          const active = highlight === entry.group;
          return (
            <button
              key={entry.group}
              type="button"
              onClick={() => onHighlight(active ? null : entry.group)}
              aria-pressed={active}
              title={entry.group === OTHER_GROUP && model.foldedGroups.length > 0 ? model.foldedGroups.join(" / ") : undefined}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                border: "1px solid var(--cmux-border-hairline)",
                borderRadius: 999,
                background: active ? "var(--cmux-hover)" : "transparent",
                color: "var(--cmux-text-secondary)",
                padding: "2px 8px",
                fontSize: "var(--cmux-font-size-xs)",
                cursor: "pointer",
              }}
            >
              <span
                aria-hidden="true"
                style={{ width: 9, height: 9, borderRadius: 2, background: paintSwatchBackground(entry), display: "inline-block" }}
              />
              {groupLabel(entry.group, groupBy)}
              <span style={{ color: "var(--cmux-text-tertiary)" }}><Num value={entry.value} kind={metricUnit(metric)} /></span>
            </button>
          );
        })}
      </div>

      <div style={noteStyle}>
        {`${model.days[0].label} 〜 ${model.days[model.days.length - 1].label}`}
        {model.foldedCount > 0 ? `・下位 ${model.foldedCount} ${groupByLabel(groupBy)}は「下位まとめ」にまとめています` : ""}
        {costNote ? `・${costNote}` : ""}
        {slot < 3 ? "・棒が細いときは、下の日別の表で数値を確認できます。" : ""}
      </div>
    </div>
  );
}
