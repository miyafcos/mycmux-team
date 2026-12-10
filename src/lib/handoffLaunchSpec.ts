import type { AgentSessionKind } from "../types";
import { sanitizeLaunchSpecValue } from "./agentCatalog";
import { useLiveBriefStore } from "../stores/liveBriefStore";

/** The model and effort a live session reported (livebrief telemetry). */
export interface HandoffSourceLaunchSpec {
  model?: string | null;
  effort?: string | null;
}

/**
 * Launch env that starts a handoff seat on the same model and effort as its source.
 * Only Codex to Codex: another vendor's model name is not a valid `--model` value,
 * and the display name telemetry keeps for other kinds is not a launch id. Values
 * that are not safe to put on a command line are dropped, and nothing is returned
 * when the source model is unknown, so the seat starts on the user's own config as before.
 */
export function handoffLaunchSpecEnv(
  sourceKind: AgentSessionKind | undefined,
  targetKind: AgentSessionKind,
  spec: HandoffSourceLaunchSpec | undefined,
): Record<string, string> {
  if (sourceKind !== "codex" || targetKind !== "codex") return {};
  const model = sanitizeLaunchSpecValue(spec?.model);
  if (!model) return {};
  const effort = sanitizeLaunchSpecValue(spec?.effort);
  return { MYCMUX_LAUNCH_MODEL: model, ...(effort ? { MYCMUX_LAUNCH_EFFORT: effort } : {}) };
}

/** The model and effort of the live session with this agent session id, when livebrief knows them. */
export function liveSourceLaunchSpec(
  sourceKind: AgentSessionKind | undefined,
  sourceSessionId: string,
): HandoffSourceLaunchSpec | undefined {
  if (!sourceKind || !sourceSessionId) return undefined;
  for (const brief of Object.values(useLiveBriefStore.getState().briefsBySession)) {
    if (brief.agentSessionId !== sourceSessionId || brief.agentKind !== sourceKind) continue;
    const model = brief.telemetry?.model;
    if (model?.name) return { model: model.name, effort: model.effort };
  }
  return undefined;
}

/** Launch env for a handoff seat, taken from the live source session; empty when unknown. */
export function liveHandoffLaunchSpecEnv(
  sourceKind: AgentSessionKind | undefined,
  targetKind: AgentSessionKind,
  sourceSessionId: string,
): Record<string, string> {
  return handoffLaunchSpecEnv(sourceKind, targetKind, liveSourceLaunchSpec(sourceKind, sourceSessionId));
}
