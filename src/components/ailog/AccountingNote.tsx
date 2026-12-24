import { useAgentServiceVisibility } from "../../hooks/useAgentServiceVisibility";
import { formatCount, formatMoney, type AccountingTotals } from "../../lib/ailog";
import { ailogServiceNames } from "../../lib/agentServiceVisibility";
import { agentServiceVisibilityStrings } from "../../lib/agentServiceVisibilityStrings";
import { noteStyle } from "./ui";

/** Without this, a CLI whose records are never read looks like one that was not used. */
function CoverageNote() {
  const visible = useAgentServiceVisibility();
  const text = agentServiceVisibilityStrings.ailogCoverage(ailogServiceNames(visible), visible("agy"));
  return text ? <div>{text}</div> : null;
}

export function AccountingNote({ accounting, sessionOnly = false }: { accounting?: AccountingTotals; sessionOnly?: boolean }) {
  if (!accounting) return null;
  return (
    <div aria-label="集計の対象と除外" style={{ ...noteStyle, display: "flex", flexDirection: "column", gap: 4 }}>
      <div>{sessionOnly ? "選んだ会話だけの使用量です。" : "合計には親と子の会話の使用量が含まれます。子の会話を表示しても合計は変わりません。"}</div>
      {!sessionOnly && <CoverageNote />}
      {accounting.legacyUsd > 0 && <div>合計のうち、親子の区別なし（元ログなし）：{formatMoney(accounting.legacyUsd)}</div>}
      <div>合計外：写し・再通知の疑い {formatCount(accounting.suspectedDuplicateRows)}件・{formatMoney(accounting.suspectedDuplicateUsd)}／照合済みの写し {formatCount(accounting.confirmedDuplicateRows)}件・{formatMoney(accounting.confirmedDuplicateUsd)}／未確定 {accounting.unresolvedRows === undefined ? "" : `${formatCount(accounting.unresolvedRows)}件・`}{formatMoney(accounting.unresolvedUsd)}</div>
      <div>「写し・再通知の疑い」は重複と確定できない記録で、実際の使用分も合計から外れる場合があります。金額はログから計算した参考値で、請求額ではありません。</div>
    </div>
  );
}
