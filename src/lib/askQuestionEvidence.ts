import { emit } from "@tauri-apps/api/event";

import { screenContentKey, type AskScreen } from "./askQuestionScan";

interface PublishedAskEvidence {
  attentionId: string;
  screen: AskScreen;
}

const publishedBySession = new Map<string, PublishedAskEvidence>();
let nextQuestion = 1;
const evidenceQueueBySession = new Map<string, Promise<unknown>>();

function enqueueEvidence<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
  const previous = evidenceQueueBySession.get(sessionId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  evidenceQueueBySession.set(sessionId, next);
  void next.finally(() => {
    if (evidenceQueueBySession.get(sessionId) === next) evidenceQueueBySession.delete(sessionId);
  });
  return next;
}

function sameTabbedFlow(previous: AskScreen, next: AskScreen): boolean {
  if (previous.tabs.length === 0 || next.tabs.length === 0) return false;
  const previousLabels = previous.tabs.map((tab) => tab.label);
  const nextLabels = next.tabs.map((tab) => tab.label);
  return previousLabels.length === nextLabels.length
    && previousLabels.every((label, index) => label === nextLabels[index]);
}

export function askQuestionAttentionId(sessionId: string, screen: AskScreen): string {
  const previous = publishedBySession.get(sessionId);
  if (
    previous
    && (screenContentKey(previous.screen) === screenContentKey(screen) || sameTabbedFlow(previous.screen, screen))
  ) {
    return previous.attentionId;
  }
  // Prompt text and options are only compared locally.
  return `ask:${sessionId}:${nextQuestion}`;
}

async function publishEvidence(payload: Record<string, unknown>): Promise<boolean> {
  try {
    await emit("mycmux:session-state-evidence", payload);
    return true;
  } catch (error) {
    if (import.meta.env.DEV) {
      console.warn("[mycmux-diag] failed to publish AskUserQuestion evidence", error);
    }
    return false;
  }
}

export async function publishAskQuestionEvidence(
  sessionId: string,
  screen: AskScreen,
  observedAt = Date.now(),
  canonicalAttention?: { attentionId: string | null; kind: string },
  republish = false,
): Promise<boolean> {
  return enqueueEvidence(sessionId, async () => {
    const attentionId = askQuestionAttentionId(sessionId, screen);
    const previous = publishedBySession.get(sessionId);
    if (
      !republish && previous?.attentionId === attentionId
      && (!canonicalAttention
        || (canonicalAttention.attentionId === attentionId && canonicalAttention.kind === "input"))
    ) {
      previous.screen = screen;
      return false;
    }

    const published = await publishEvidence({
      session_id: sessionId,
      attention: "input",
      attention_id: attentionId,
      detail: null,
      observed_at: observedAt,
      confidence: 0.9,
      stale_after: 30_000,
      complete: true,
      resync: false,
    });
    if (published) {
      if (previous?.attentionId !== attentionId) nextQuestion++;
      publishedBySession.set(sessionId, { attentionId, screen });
    }
    return published;
  });
}

export function publishedAskQuestionAttentionId(sessionId: string): string | null {
  return publishedBySession.get(sessionId)?.attentionId ?? null;
}

export function hasPublishedAskQuestionEvidence(
  sessionId: string,
  attentionId: string,
): boolean {
  return publishedAskQuestionAttentionId(sessionId) === attentionId;
}

export function releaseAskQuestionEvidence(sessionId: string): void {
  publishedBySession.delete(sessionId);
}

export async function clearAskQuestionEvidence(
  sessionId: string,
  observedAt = Date.now(),
): Promise<boolean> {
  return enqueueEvidence(sessionId, async () => {
    if (!publishedBySession.has(sessionId)) return false;
    const published = await publishEvidence({
      session_id: sessionId,
      attention: "none",
      attention_id: null,
      detail: null,
      observed_at: observedAt,
      confidence: 0.9,
      stale_after: 30_000,
      complete: true,
      resync: false,
    });
    if (published) publishedBySession.delete(sessionId);
    return published;
  });
}

export function resetAskQuestionEvidenceForTests(): void {
  publishedBySession.clear();
  nextQuestion = 1;
  evidenceQueueBySession.clear();
}
