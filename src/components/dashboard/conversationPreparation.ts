import { useEffect, useState } from "react";
import type { DashboardCardModel } from "./dashboardModel";

export const CONVERSATION_PREPARATION_MS = 30_000;

export function conversationPreparationDeadline(card: DashboardCardModel): number | null {
  if (card.neverStarted || card.telemetryHealth === "ended" || card.telemetryHealth === "unavailable"
    || card.dormantCompletion || card.tab.lifecycle === "declared"
    || card.volatileMetadata?.ptyAlive === false) return null;
  const started = card.volatileMetadata?.liveAgentStartedAt ?? card.statusSignals?.processStartedAt;
  return typeof started === "number" && Number.isFinite(started) && started > 0
    && started <= Date.now() ? started + CONVERSATION_PREPARATION_MS : null;
}

export function useConversationPreparation(deadline: number | null | undefined): boolean {
  const [, refresh] = useState(0);
  const active = typeof deadline === "number" && Number.isFinite(deadline) && Date.now() < deadline;
  useEffect(() => {
    if (!active || typeof deadline !== "number") return;
    const timer = setTimeout(() => refresh(value => value + 1), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline, active]);
  return active;
}
