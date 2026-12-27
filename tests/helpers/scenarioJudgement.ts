import { sampleSeat } from "./sampleSeat";

/** The same backend samples drive the dashboard model and the mention menu. */
export const dashboardSeatCases = [
  [sampleSeat("needs_answer"), "needsHuman", "要回答"],
  [sampleSeat("error"), "error", "エラー"],
  [sampleSeat("working", { turn_active: true }), "running", "作業中"],
  [sampleSeat("ended", { review: true }), "done", "要確認"],
  [sampleSeat("ended", { done_marked: true }), "acknowledged", "完了"],
  [sampleSeat("idle"), "idle", "待機"],
  [sampleSeat("stopped"), "stopped", "終了済み"],
  [sampleSeat("unknown"), "unknown", "状態確認不能"],
] as const;
