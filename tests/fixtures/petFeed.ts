import type { FeedSessionPayload, SessionAttentionKind, SessionUiState } from "../../src/lib/ipc";
import type { SessionActivity } from "../../src/lib/sessionStatusSignals";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import type { Seat } from "../../src/lib/seat";
import { sampleSeat } from "../helpers/sampleSeat";

export const PET_TEST_NOW = 1_800_000_000_000;

export interface PetFeedOptions {
  kind?: SessionAttentionKind;
  uiState?: SessionUiState;
  activity?: SessionActivity;
  lastOutputAt?: number;
  stateSince?: number;
  attentionId?: string;
  /** What the backend says; left out, the one it would answer for this notification and activity. */
  seat?: Seat;
}

function backendSeat(kind: SessionAttentionKind, activity: SessionActivity): Seat {
  if (kind === "input" || kind === "approval") return sampleSeat("needs_answer");
  if (kind === "rate_limited") return sampleSeat("limit");
  if (kind === "error") return sampleSeat("error");
  if (kind === "done") return sampleSeat("ended", { review: true, unread: true });
  return sampleSeat(activity === "streaming" || activity === "running_silent" ? "working" : "idle");
}

/** The real status.changed wire shape, including the optional activity fields. */
export function petFeedSession(sessionId: string, revision = 1, options: PetFeedOptions = {}): FeedSessionPayload {
  const kind = options.kind ?? "none";
  const signals = {
    activity: options.activity ?? "idle",
    last_output_at: options.lastOutputAt ?? null,
    health: "fresh",
  };
  return {
    session_id: sessionId,
    session_revision: revision,
    status: {
      ...signals,
      session_epoch: 1,
      lifecycle: "alive",
      attention: {
        attention_id: kind === "none" ? null : options.attentionId ?? `${sessionId}:${revision}:${kind}`,
        kind,
        detail: null,
        state_since: options.stateSince ?? PET_TEST_NOW - 60_000,
      },
      ui_state: options.uiState ?? (kind === "done" ? "done" : kind === "none" ? "idle" : "waiting"),
      seat: options.seat ?? backendSeat(kind, signals.activity),
    },
  };
}

export function publishPetFeed(sessionId: string, options: PetFeedOptions): void {
  const store = useSessionAttentionStore.getState();
  const revision = (store.attentionBySession[sessionId]?.sessionRevision ?? 0) + 1;
  store.applyChanged({
    ...petFeedSession(sessionId, revision, options),
    v: 2,
    kind: "event",
    event: "status.changed",
    server_epoch: "pet-test-server",
    seq: store.lastSeq + 1,
  });
}
