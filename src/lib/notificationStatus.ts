import type { DispatchEntry } from "./ipc";
import { isSeatRunning, type Seat } from "./seat";

export type EffectiveStatus = "waiting" | "working" | "idle";

const SHELL_LEAVES: ReadonlySet<string> = new Set([
  "bash",
  "sh",
  "zsh",
  "fish",
  "pwsh",
  "powershell",
  "cmd",
  "dash",
  "ksh",
]);

export function isShellProcess(processName?: string): boolean | undefined {
  if (!processName) return undefined;
  const leaf = processName.toLowerCase().replace(/\.exe$/, "");
  return SHELL_LEAVES.has(leaf);
}

/** The dot beside a tab: what the backend's seat says, in the dot's three colours. */
export function deriveDisplayStatus(seat: Seat | null | undefined): EffectiveStatus {
  if (!seat || seat.dormant || seat.done_marked) return "idle";
  if (seat.kind === "needs_answer" || (seat.kind === "unknown" && seat.needs_you)) return "waiting";
  return isSeatRunning(seat) ? "working" : "idle";
}

const dispatchStateLabels: Record<DispatchEntry["liveState"], string> = {
  CLOSED: "終了済み",
  DONE: "完了",
  DONE_NEEDS_REVIEW: "完了・未確認",
  ASK: "判断待ち",
  NO_LOG: "ログ未作成",
  RUNNING: "実行中",
  RATE_LIMITED: "レート制限で待機中",
  STALL: "停止",
  UNKNOWN: "不明",
};

export function dispatchStateLabel(state: DispatchEntry["liveState"]): string {
  return dispatchStateLabels[state];
}
