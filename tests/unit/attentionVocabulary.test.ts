import { describe, expect, it } from "vitest";

import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";

const forbidden = ["WorkOrder", "AttentionGate", "AttentionCard", "fingerprint", "upsert", "Outbox", "Integrator", "predicate", "DAG", "candidate", "emit", "SessionRef"];

type DashboardStringKey = keyof typeof dashboardStrings;

// Any function that cannot be invoked by this test must be named here with a
// reason. Keep this list empty while every dashboard string function is covered.
const functionExclusions: Readonly<Record<string, string>> = {};

const functionSamples: Partial<Record<DashboardStringKey, readonly unknown[][]>> = {
  childAnswers: [[1], [3]],
  finishedChildren: [[1], [3]],
  viewersInPlace: [["案件", true, false], ["Workspace 1", false, true], ["Workspace A", true, true]],
  collapsedDone: [[1]],
  collapsedIdle: [[1]],
  clearDoneButton: [[1]],
  countUnit: [[1]],
  paneLocation: [[1, 2]],
  breadcrumb: [["workspace", 1, 2]],
  elapsed: [[0], [60]],
  delegatedTo: [["Coordinator"]],
  backgroundWork: [[1], [3]],
  lastActivityAgo: [[0], [12], [60]],
  stallSince: [[1]],
  watchLastTick: [["now"]],
  watchNextTick: [["later"]],
  watchDueIn: [[1]],
  watchAgo: [[1]],
  totalSummary: [[1, 1]],
  filteredSummary: [[1, 2]],
  chatColumnLimitButtonLabel: [[1], [5]],
  chatColumnCapLabel: [[3], [5]],
  askQuestionTabProgress: [[1, 3]],
  askQuestionStopReason: [["busy"], ["stale_question"], ["other"]],
  userTurnNavAriaLabel: [[3, 12]],
  interventionRejected: [["reason"]],
  interventionReason: [["target_missing"], ["transport"], ["reply_contains_control_character"], ["reply_too_large"],
    ["empty_reply"], ["foreground_agent_ownership"], ["other"]],
  lastCheckedAgo: [[1]],
  noUpdateFor: [[1]],
  removeMention: [["agent"]],
  dispatchPreview: [[1]],
  dispatchResults: [[1]],
  dispatchRetryFailed: [[1]],
  dispatchMode: [["plain"], ["status-request"], ["answer-forward"], ["continue"]],
  attentionFactKindLabel: [["pendingQuestion", null], ["queuedInput", 5], ["noUpdate", 45], ["noUpdate", null]],
  attentionActionLabel: [["openSession"], ["answerQuestion"], ["retryWorkItem"], ["reviewConflict"], ["raiseBudget"], ["acknowledgeGoalReached"]],
  attentionKindLabel: [["agentAsked"], ["workStopped"], ["reportsComplete"], ["completionWithoutTests"], ["budgetReached"], ["outOfScopeWrite"], ["conflictDetected"], ["goalReached"], ["nextItemReady"], ["workOrderStalled"], ["sessionBoardIncident"]],
  contractRoleMenuFor: [["agent"]],
  contractExecutionDetail: [["agent"]],
  contractReference: [["source", "event"]],
  contractCoverageSummary: [[1, 1, 0, 0], [1, 1, 0, 1]],
  contractRunSourcesAcquired: [[1]],
  aiSuggestionFailureReason: [
    ["ai_disabled"], ["cli_not_found"], ["cli_failed"], ["invalid_output"],
    ["timeout"], ["provider_model_mismatch"], ["internal"], ["duplicate_request"],
    ["no_context"],
  ],
  nextActionFailed: [["reason"]],
  nextActionMoreCount: [[1], [2]],
  pathActionFailed: [["reason"]],
  progressReports: [[null], [2]],
  repliedAt: [["12:30"]],
  madeFilesTitle: [[1]],
  madeFilesMore: [[1]],
  webTranscriptFetchedAt: [["12:30"]],
};

function stringLeaves(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringLeaves);
  if (value && typeof value === "object") return Object.values(value).flatMap(stringLeaves);
  return [];
}

function renderedFunctionStrings(): string[] {
  const rendered: string[] = [];
  for (const [rawKey, value] of Object.entries(dashboardStrings)) {
    if (typeof value !== "function") continue;
    const key = rawKey as DashboardStringKey;
    const exclusion = functionExclusions[key];
    if (exclusion) continue;
    const samples = functionSamples[key];
    if (!samples) {
      throw new Error(`dashboardStrings.${key} has no representative invocation`);
    }
    for (const args of samples) {
      const output = (value as (...args: unknown[]) => unknown)(...args);
      expect(typeof output, `dashboardStrings.${key}(${JSON.stringify(args)})`).toBe("string");
      rendered.push(output as string);
    }
  }
  for (const key of Object.keys(functionSamples) as DashboardStringKey[]) {
    expect(typeof dashboardStrings[key], `stale sample for dashboardStrings.${key}`).toBe("function");
  }
  for (const key of Object.keys(functionExclusions)) {
    expect(typeof dashboardStrings[key as DashboardStringKey], `stale exclusion for dashboardStrings.${key}`).toBe("function");
  }
  return rendered;
}

describe("attention vocabulary", () => {
  it("keeps forbidden implementation terms out of dashboard string values", () => {
    const strings = [...stringLeaves(dashboardStrings), ...renderedFunctionStrings()];
    for (const term of forbidden) {
      expect(strings.some((value) => value.includes(term)), term).toBe(false);
    }
  });
});
