import { buildMentionCandidates, type MentionMenuCandidate } from "../../lib/mentionModel";
import { isAgentCard, resolveDisplayState, type DashboardCardModel, type DashboardDisplayState } from "./dashboardModel";
import { stateLabels } from "./stateLabels";

export function unavailableMentionReason(target: DashboardCardModel): string | null {
  if (target.tab.type === "web") return `「${target.label}」はWebページです。宛先から外してください。`;
  if (target.neverStarted || target.tab.lifecycle === "declared") {
    return `「${target.label}」は未起動です。タブを開くか、宛先から外してください。`;
  }
  return null;
}

export type DashboardMentionCandidate = MentionMenuCandidate & { displayState: DashboardDisplayState };

/** Keep presentation state separate from the words and from dispatch routing. */
export function buildDashboardMentionCandidates(targets: readonly DashboardCardModel[]): DashboardMentionCandidate[] {
  const stateByTab = new Map<string, DashboardDisplayState>();
  const inputs = targets.filter(target => !unavailableMentionReason(target)).map((target) => {
    const displayState = resolveDisplayState(target);
    if (!stateByTab.has(target.tab.id)) stateByTab.set(target.tab.id, displayState);
    return {
      logicalSessionId: target.tab.id,
      sessionId: target.tab.sessionId,
      label: target.label,
      workspaceName: target.workspace.name,
      statusLabel: stateLabels(displayState, isAgentCard(target)).tooltip,
      isWorking: stateLabels(displayState).activity === "working",
    };
  });
  return buildMentionCandidates(inputs).map((candidate) => ({
    ...candidate,
    displayState: candidate.kind === "working-all" ? "running" : stateByTab.get(candidate.logicalSessionId) ?? "unknown",
  }));
}
