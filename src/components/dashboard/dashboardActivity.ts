import type { SeatWorkKind } from "../../lib/seat";
import { dashboardStrings } from "./dashboardStrings";
import { resolveDisplayState, type DashboardCardModel } from "./dashboardModel";

const workKinds = ["command", "agent", "monitor"] as const;
const workKindOf: Partial<Record<SeatWorkKind, (typeof workKinds)[number]>> = {
  command: "command", monitor: "monitor",
  subagent: "agent", workflow: "agent", teammate: "agent", cloud_session: "agent",
};

/** The work the backend says is left, for the badge that lists its kinds. */
export function dashboardBackgroundWork(card: DashboardCardModel) {
  const seat = card.seat;
  if (!seat || seat.dormant || seat.done_marked || seat.work.shown === 0) return null;
  const kinds = workKinds.filter(key => seat.work.kinds.some(item => item.count > 0 && workKindOf[item.kind] === key));
  if (seat.work.shown === null && !kinds.length) return null;
  return { count: seat.work.shown, kinds };
}

/** Keep list and conversation headers on the same description. */
export function dashboardActivity(card: DashboardCardModel): string | null {
  if (card.seat?.kind !== "working" || resolveDisplayState(card) !== "running" || card.telemetryHealth !== "live") return null;
  const autonomy = card.brief?.autonomy;
  if ((autonomy?.openToolCount ?? 0) > 0) return card.activityText || dashboardStrings.stateRunning;
  if ((autonomy?.armedBackgroundCount ?? 0) > 0) {
    // Only the separate badge knows which jobs are running. This count includes wakeups.
    return dashboardStrings.stateRunning;
  }
  if ((autonomy?.pendingNotificationCount ?? 0) > 0) return dashboardStrings.modelResponseWait;
  return autonomy ? dashboardStrings.modelResponseWait : card.activityText || dashboardStrings.stateRunning;
}
