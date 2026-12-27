import { formatCount, mirrorWarningLabel, reimportSpaceMessage, type StorageVolume } from "../../lib/ailog";
import { jobDisplayError, useAilogJobStore } from "../../stores/useAilogJobStore";
import { Chip } from "./ui";

function position(ms: number): string {
  return new Date(ms).toLocaleString("ja-JP", {
    year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

function space(volume: StorageVolume | null | undefined, low: boolean, threshold = 4): string {
  const disk = volume?.drive ? `${volume.drive} ドライブ` : "保存先のディスク";
  if (!low) return `${disk}の空きを確かめられません。`;
  const current = volume?.freeBytes == null ? "" : `現在の空き容量は ${(volume.freeBytes / 2 ** 30).toFixed(1)} GB です。`;
  return `${current}${disk}の空きを ${threshold} GB 以上にすると、自動で再開します。`;
}

export function IndexBadge() {
  const index = useAilogJobStore((state) => state.index);
  const running = index.status?.running ?? false;
  const progress = index.progress;
  const error = jobDisplayError(index);
  const mirrorWarning = mirrorWarningLabel(index.status?.mirrorWarningCode ?? null);

  const history = index.status?.historyHold;
  const hold = index.status?.indexHold;
  const finished = hold?.lastFinishedAt || index.status?.lastFinishedAt;
  if (history || hold || mirrorWarning) {
    const mirrorCode = index.status?.mirrorWarningCode;
    const mirrorLow = !!mirrorWarning && !!mirrorCode?.endsWith("_low_space");
    const low = hold?.reason === "low" || history?.reason === "low" || mirrorLow;
    const unknown = hold?.reason === "unknown" || history?.reason === "unknown" || (!!mirrorWarning && !mirrorLow);
    const tier2Only = !history && !hold && mirrorCode?.startsWith("ailog.mirror.warning.tier2_");
    const label = tier2Only ? "全文の控えの保存を止めています"
      : low ? "空きが少ないため、取り込みを止めています"
      : unknown ? "空きを確かめられないため、取り込みを止めています"
      : history?.reason === "recovering" ? "保留中の履歴を反映しています" : "履歴の取り込みを保留しています";
    const details: string[] = [];
    if (history) {
      details.push(`履歴は${history.sources}件の会話で${position(history.firstPendingAt)}以降に未反映分があります。`);
      if (history.reason === "low" || history.reason === "unknown") details.push(space(history, history.reason === "low"));
    }
    if (hold) {
      details.push(finished ? `前回の取り込みは${position(finished)}です。` : "まだ取り込みが完了していません。");
      details.push(reimportSpaceMessage(hold) ?? space(hold, hold.reason === "low"));
    }
    if (history || hold) details.push("新しい会話は反映まで検索や集計に出ません。");
    if (mirrorWarning) {
      details.push(mirrorWarning, space(index.status?.mirrorVolume, mirrorLow, mirrorCode?.includes(".tier2_") ? 11 : 4));
      if (mirrorCode === "ailog.mirror.warning.tier2_space_unknown") {
        details.push("設定 → 作業の補助と自動化 → 会話の記録を残す で保存先を確認してください。");
      }
      details.push(`全文の控えは${index.status?.mirrorVerified ?? 0}件を確認済み、${index.status?.mirrorPending ?? 0}件が保留中です。`);
    }
    return <div role="status" style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
      <Chip tone="warn" title={[...new Set(details)].join("\n")}>{label}</Chip>
    </div>;
  }

  if (running) {
    const discovering = !progress || (progress.phase !== "parsing" && progress.phase !== "done");
    if (discovering) return <Chip>ファイルを確認中…</Chip>;
    const done = progress?.filesDone ?? index.status?.filesDone ?? 0;
    const total = progress?.filesTotal ?? index.status?.filesTotal ?? 0;
    return <Chip>{`分析中… ${formatCount(done)}/${formatCount(total)}`}</Chip>;
  }

  if (error && index.autoStarted && !index.status?.reimport) {
    return (
      <Chip tone="warn">
        自動取り込みに失敗 · メニューから再実行
      </Chip>
    );
  }

  return null;
}
