import { formatCount, formatMoney, formatScore, type Overview, type RangePreset, type Totals } from "../../lib/ailog";
import { metricFromTotals, previousPeriodLabel } from "./UsageTotals";
import { formatMetric, formatMetricFull, usageMetricInfo, type UsageMetric } from "./usageModel";
import { noteStyle } from "./ui";

export function AilogOverview({ overview, metric, preset, previousTotals, previousTotalsStatus, filtered }: {
  overview: Overview; metric: UsageMetric; preset: RangePreset; previousTotals: Totals | null;
  previousTotalsStatus: "idle" | "loading" | "ready" | "error"; filtered: boolean;
}) {
  const value = metricFromTotals(overview.totals, metric);
  const cards = [
    { label: usageMetricInfo(metric).label, value: formatMetric(value, metric), title: formatMetricFull(value, metric) + "。" + usageMetricInfo(metric).hint,
      note: previousPeriodLabel(metric, overview.totals, previousTotals, previousTotalsStatus, preset) },
    { label: "コスト相当", value: formatMoney(overview.totals.costUsd), title: "公表価格やログに記録された金額に基づく参考値で、請求額ではありません。円表示には設定した為替レートを使います。",
      note: "価格情報あり " + Math.round(overview.priceCoverage.coveredTokenRatio * 100) + "%" },
    { label: "対象会話の依頼数", value: filtered ? "—" : formatCount(overview.totals.userMessages),
      title: "集計の対象は、期間中に会話の記録があるセッションです。利用者からの依頼は、期間外の分も含めて数えます。",
      note: filtered ? "モデル別には集計しません" : "期間中に動いた会話の全依頼（期間外も含む）" },
    { label: "手戻り指標の平均", value: filtered ? "—" : formatScore(overview.rework.avgScore),
      title: "セッションごとに、手戻りの兆候をログから0〜100で数値化した平均です。値が低いほど兆候が少なく、作業の品質は評価しません。",
      note: filtered ? "モデル別には集計しません" : "相対指標 0〜100" },
  ];
  return <div data-ailog-headlines style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 180px), 1fr))", gap: 12 }}>
    {cards.map(card => <div key={card.label} title={card.title} style={{ borderLeft: "2px solid var(--cmux-accent)", padding: "4px 12px" }}>
      <div style={noteStyle}>{card.label}</div><div style={{ fontSize: "var(--cmux-font-size-md)", fontWeight: 700, margin: "4px 0" }}>{card.value}</div><div style={noteStyle}>{card.note}</div>
    </div>)}
  </div>;
}
