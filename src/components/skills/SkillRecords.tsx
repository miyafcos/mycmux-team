import type { SkillRow, SkillUsageRecord } from "../../lib/skillsApi";
import { dateTime } from "../agentDesign/presentation";
export function skillFileInfo(row: SkillRow) {
  const place = row.places?.find(value => value.path === row.docPath) ?? row.places?.[0];
  // Legacy rows use zero for missing metadata; a measured place preserves zero.
  return { size: { chars: place?.chars ?? null, lines: place?.lines ?? null,
    bytes: place ? place.bytes : row.docPath && (row.fileSize > 0 || row.modifiedAt > 0) ? row.fileSize : null },
    modifiedAt: place ? place.modifiedAt : row.modifiedAt > 0 ? row.modifiedAt : null };
}
export function skillRecord(row: SkillRow, service: "claude" | "codex"): SkillUsageRecord {
  return row.usageRecords?.[service] ?? { status: service === "codex" && row.codexRecorded ? "available" : "unavailable", count: service === "codex" && row.codexRecorded ? row.usage.codex : null, lastAt: null, source: service === "claude" ? "skillUsage" : "usage_codex.json", ...(service === "codex" ? { days: 90 } : {}) };
}
export function usageText(row: SkillRow, service: "claude" | "codex") {
  const record = skillRecord(row, service);
  if (record.status !== "available") return record.status === "failed" ? "集計に失敗" : "記録は未取得";
  return record.count === 0 ? "記録なし（0）" : record.count + (service === "claude" ? " 回の呼び出し" : " 会話");
}
export function SkillRecords({ row }: { row: SkillRow }) {
  return <section className="skills-records"><h3>使われた記録</h3><div>{(["claude", "codex"] as const).map(service => { const record = skillRecord(row, service); return <article key={service}><strong>{service === "claude" ? "Claude Code の呼び出し" : "Codex の会話数"}</strong><p>{usageText(row, service)}</p><p>最後の記録 {record.lastAt ? dateTime(record.lastAt) : "日時は未取得"}</p><small>出所 {record.source} · {service === "codex" ? "直近 " + (record.days ?? 90) + " 日に更新された会話を、1つの会話につき1件と数えます。表示時刻は会話の最終更新日時です。" : "集計の開始日と、すべての呼び出しが記録されているかは不明です。"}</small></article>; })}</div><p>記録がなくても、使っていないとは限りません。最近の利用を1件ずつ記録していないため、今回どの手順を読み、実行したか、その結果は分かりません。</p>{row.usageRecords && <small>取得日時 {dateTime(row.usageRecords.sampledAt)}</small>}</section>;
}
