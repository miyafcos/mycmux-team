import { buildMentionCandidates, type MentionMenuCandidate } from "../../lib/mentionModel";
import { cardWords, resolveDisplayState, type DashboardCardModel } from "./dashboardModel";
import type { DashboardStatus } from "./DashboardUi";
import { shownName } from "../../lib/autoNameOwnership";

export function unavailableMentionReason(target: DashboardCardModel): string | null {
  if (target.tab.type === "web") return `「${target.label}」はWebページです。宛先から外してください。`;
  if (target.neverStarted || target.tab.lifecycle === "declared") {
    return `「${target.label}」は未起動です。タブを開くか、宛先から外してください。`;
  }
  return null;
}

/** `displayState` is the mark beside the name, the same one the session row shows. */
export type DashboardMentionCandidate = MentionMenuCandidate & { displayState: DashboardStatus };

/** Keep presentation state separate from the words and from dispatch routing. */
export function buildDashboardMentionCandidates(targets: readonly DashboardCardModel[]): DashboardMentionCandidate[] {
  const markByTab = new Map<string, DashboardStatus>();
  const inputs = targets.filter(target => !unavailableMentionReason(target)).map((target) => {
    const words = cardWords(target);
    if (!markByTab.has(target.tab.id)) markByTab.set(target.tab.id, words?.mark ?? "unknown");
    return {
      logicalSessionId: target.tab.id,
      sessionId: target.tab.sessionId,
      label: target.label,
      workspaceName: shownName(target.workspace.name),
      statusLabel: words?.label ?? "",
      isWorking: resolveDisplayState(target) === "running",
    };
  });
  return buildMentionCandidates(inputs).map((candidate) => ({
    ...candidate,
    displayState: candidate.kind === "working-all" ? "running" : markByTab.get(candidate.logicalSessionId) ?? "unknown",
  }));
}
