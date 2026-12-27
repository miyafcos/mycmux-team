import type { LiveSessionBrief, SemanticEventEnvelope } from "../../lib/livebrief";
import type { AskQuestionSessionState } from "../../stores/askQuestionStore";
import type { SessionAttention } from "../../stores/sessionAttentionStore";
import { justAnswered, questionModel } from "./interventionRouting";

export interface AskStripSource {
  tabId: string;
  sessionId: string;
  label: string;
  brief: LiveSessionBrief | undefined;
  events: readonly SemanticEventEnvelope[] | undefined;
  ask?: AskQuestionSessionState;
  attention?: SessionAttention;
}

export interface AskStripItem { tabId: string; sessionId: string; label: string; prompt: string; }

export function buildAskStripItems(sources: readonly AskStripSource[], now: number): AskStripItem[] {
  return sources.flatMap((source) => {
    const { attention } = source;
    // As on its card: a screen read before the answer says nothing once the session has moved on.
    const screenPrompt = !attention || attention.kind === "input" ? source.ask?.screen?.question?.trim() : undefined;
    if (screenPrompt) {
      return [{ tabId: source.tabId, sessionId: source.sessionId, label: source.label, prompt: screenPrompt }];
    }
    if (justAnswered(source.ask, attention, now)) return [];
    const question = questionModel(source.brief, source.events, attention);
    return question ? [{ tabId: source.tabId, sessionId: source.sessionId, label: source.label, prompt: question.prompt }] : [];
  });
}
