import { seatWorkLabel } from "../../lib/seatPresentation";
import type { ResumeRow } from "../../lib/resumeSelection";

export const resumeMessage = "再起動したので、続きをお願いします";

export const resumeStrings = {
  title: "途中で止まった会話",
  explanation: `選んだ会話に「${resumeMessage}」と送ります。`,
  close: "閉じる",
  dismiss: "もう出さない",
  stop: "止める",
  stopping: "止めました。途中だった 1 件の結果を確かめています",
  one: "それでも 1 件続ける",
  lowMemory: "空きメモリが少ないため止めました。",
  remaining: (n: number) => `残り ${n} 件`,
  finished: (n: number) => `返事が終わっていた会話 ${n} 件`,
  resume: (n: number) => `選んだ ${n} 件を続ける`,
};

export function resumeReason(row: ResumeRow): string {
  if (row.running) return "もう動いています";
  if (row.result === "continued") return "続けた";
  if (row.result === "notDelivered") return row.reason ? `届いていない。${row.reason}` : "届いていない";
  if (row.result === "uncertain") return "届いたか確かめられない";
  if (row.reason) return row.reason;
  if (row.covered) return "親のタブが進めます";
  switch (row.state) {
    case "midway": return "途中で停止";
    case "background": return seatWorkLabel(row.workCount ?? null);
    case "question": return "回答待ち";
    case "error": return "エラーで停止";
    case "stopped": return "自分で停止";
    case "limit": return "使用量の上限";
    case "unknown": return "状態が分からない";
    case "waiting": return "子のタブが終わったら続けてください";
    case "missing": return "元の会話の記録が見つかりません";
    default: return "";
  }
}
