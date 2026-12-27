import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  InterventionResult,
  LiveSessionBrief,
  PendingOption,
  SemanticEvent,
  SemanticEventEnvelope,
} from "../../src/lib/livebrief";
import type { Seat, SeatKind } from "../../src/lib/seat";
import type { AskQuestionSessionState } from "../../src/stores/askQuestionStore";
import type { SessionAttention } from "../../src/stores/sessionAttentionStore";
import { buildAttentionFactCards } from "../../src/components/dashboard/attentionModel";
import { sampleSeat } from "../helpers/sampleSeat";

// send_intervention は Rust 側の invoke。ここでは「返ってきた結果で brief を
// 書き換えないこと」を見たいだけなので、返り値だけ差し替える。
const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(),
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const {
  ANSWER_SETTLES_MS,
  answeredSinceRead,
  chooseOption,
  canSendIntervention,
  justAnswered,
  questionModel,
  resolveComposerRoute,
  runIntervention,
  useInterventionFeedbackStore,
  waitsForAnswer,
} = await import("../../src/components/dashboard/interventionRouting");
const { useLiveBriefStore } = await import("../../src/stores/liveBriefStore");

function brief(overrides: Partial<LiveSessionBrief> = {}): LiveSessionBrief {
  return {
    ptySessionId: "pty-1",
    agentSessionId: "agent-1",
    agentKind: "codex",
    ptyInstanceId: "inst-1",
    ptyGeneration: 1,
    sourceRevision: 7,
    ptyInputRevision: 3,
    task: null,
    latestInstruction: null,
    taskSourceEventIds: [],
    activityKind: null,
    activityText: null,
    activitySourceEventId: null,
    checkpoint: null,
    checkpointEvidenceEventIds: [],
    pendingInputKind: null,
    pendingPrompt: null,
    pendingOptions: [],
    promptEventId: "prompt-1",
    promptHash: "hash-1",
    eventSeq: 12,
    operationalState: "running",
    telemetryHealth: "live",
    lastEventAt: 1_000,
    lastSuccessfulReadAt: 1_000,
    updatedAt: 1_000,
    serviceEpoch: "epoch-1",
    briefRevision: 4,
    ...overrides,
  };
}

let sequence = 0;
function envelope(kind: SemanticEvent): SemanticEventEnvelope {
  sequence += 1;
  return {
    eventId: `e${sequence}`,
    sourceRevision: sequence,
    occurredAt: 1_000 + sequence,
    sourceByteStart: 0,
    sourceByteEnd: 1,
    kind,
  };
}

const options: PendingOption[] = [
  { id: "yes", label: "はい" },
  { id: "no", label: "いいえ" },
];

describe("a question the record still shows after it was answered", () => {
  const asked = (agentKind: string, over: Partial<LiveSessionBrief> = {}) => brief({ agentKind, operationalState: "needsHuman",
    pendingInputKind: "choice", pendingPrompt: "どの並びにしますか？", ...over });
  const says = (kind: SeatKind, seat: Partial<Seat> = {}, attention: SessionAttention["kind"] = "none") => ({
    sessionId: "pty-1", sessionEpoch: 1, attentionId: "att-2", kind: attention, detail: null, sessionRevision: 1, uiState: "working",
    stateSince: 1, occurrenceOrder: 1, seat: sampleSeat(kind, seat),
  }) as SessionAttention;
  const ask = (blocking: boolean) => ({ kind: "input" as const, since: 1, count: 1, blocking });
  const open = (item: LiveSessionBrief, attention?: SessionAttention) => [waitsForAnswer(item, attention),
    questionModel(item, [], attention) !== null, resolveComposerRoute(item, true, false, attention).kind === "intervention"];

  it.each(["claude", "claude-codex", "codex"])("is over once the seat of %s stops asking", (agentKind) => {
    for (const attention of [says("working"), says("ended", {}, "done"), says("background")]) {
      expect(answeredSinceRead(asked(agentKind), attention)).toBe(true);
      expect(open(asked(agentKind), attention)).toEqual([false, false, false]);
    }
  });

  it("stays while the seat still asks, does not know, or is not there", () => {
    for (const attention of [says("needs_answer", { ask: ask(true) }, "input"), says("needs_answer", { ask: ask(true) }, "approval"),
      says("working", { ask: ask(false) }), says("unknown"), { ...says("working"), seat: null }, undefined]) {
      expect(open(asked("claude"), attention)).toEqual([true, true, true]);
    }
  });

  it("stays where the seat does not follow what is asked", () => {
    expect(open(asked("grok"), says("working"))).toEqual([true, true, true]);
    expect(open(asked("codex", { pendingInputKind: "permission" }), says("working"))).toEqual([true, true, true]);
  });
});

describe("a question that was just answered here", () => {
  const ask = { answered: { attentionId: "asked", at: 1_000 } } as AskQuestionSessionState;
  const reported = (kind: SessionAttention["kind"], attentionId = "asked") => ({ kind, attentionId }) as SessionAttention;

  it("is over for as long as the reports of it may take", () => {
    for (const attention of [undefined, reported("input"), reported("approval"), reported("none", "reply"), reported("done", "reply")]) {
      expect(justAnswered(ask, attention, 1_000 + ANSWER_SETTLES_MS - 1)).toBe(true);
      expect(justAnswered(ask, attention, 1_000 + ANSWER_SETTLES_MS)).toBe(false);
    }
  });

  it("leaves no notice of it either, until the answer turns out not to have arrived", () => {
    const pending = brief({ agentKind: "claude", operationalState: "needsHuman", pendingInputKind: "choice", pendingPrompt: "どちらにしますか？" });
    const notices = (now: number, session?: AskQuestionSessionState) => buildAttentionFactCards([{ sessionId: "pty-1", label: "集計表", brief: pending,
      attention: { ...reported("input"), seat: sampleSeat("needs_answer") }, ask: session, now, noUpdateMinutes: null }]).map((card) => card.kind);
    expect(notices(1_001)).toEqual(["pendingQuestion"]);
    expect(notices(1_001, ask)).toEqual([]);
    expect(notices(1_000 + ANSWER_SETTLES_MS, ask)).toEqual(["pendingQuestion"]);
  });

  it("does not hide the next one, or anything where no answer was given", () => {
    expect(justAnswered(ask, reported("input", "next"), 1_001)).toBe(false);
    expect(justAnswered(ask, reported("approval", "next"), 1_001)).toBe(false);
    expect(justAnswered(undefined, reported("input"), 1_001)).toBe(false);
  });
});

describe("resolveComposerRoute", () => {
  it("routes a live needsHuman brief through the intervention path", () => {
    expect(resolveComposerRoute(brief({ operationalState: "needsHuman" }), true)).toEqual({ kind: "intervention" });
  });

  it("keeps the composer usable while the agent is running (input is queued by the TUI)", () => {
    expect(resolveComposerRoute(brief({ operationalState: "running" }), true))
      .toEqual({ kind: "paneSendText" });
  });

  it("falls back to raw pane input when the agent is ready or in any other live state", () => {
    expect(resolveComposerRoute(brief({ operationalState: "ready" }), true)).toEqual({ kind: "paneSendText" });
    expect(resolveComposerRoute(brief({ operationalState: "somethingElse" }), true)).toEqual({ kind: "paneSendText" });
  });

  it("falls back to raw pane input for ended, unlinked, and unreadable telemetry", () => {
    for (const telemetryHealth of ["ended", "unlinked", "unavailable"]) {
      expect(resolveComposerRoute(brief({ telemetryHealth, operationalState: "needsHuman" }), true), telemetryHealth)
        .toEqual({ kind: "paneSendText" });
    }
  });

  it("uses the raw pane path when there is no brief at all but a pty exists", () => {
    expect(resolveComposerRoute(undefined, true)).toEqual({ kind: "paneSendText" });
  });

  it("disables everything when the tab was never started", () => {
    expect(resolveComposerRoute(undefined, false)).toEqual({ kind: "disabled", reason: "notStarted" });
    // A Web pane has no PTY to write to, however live its page looks.
    expect(resolveComposerRoute(undefined, true, true)).toEqual({ kind: "disabled", reason: "webPane" });
    expect(resolveComposerRoute(brief({ telemetryHealth: "ended" }), false))
      .toEqual({ kind: "disabled", reason: "notStarted" });
  });
});

describe("questionModel", () => {
  it("prefers the brief's pending question over the event stream", () => {
    const events = [envelope({
      type: "question",
      prompt_event_id: "prompt-old",
      provider_call_id: "call-old",
      prompt: "古い質問",
      kind: "yesNo",
      options: [],
    })];
    const model = questionModel(
      brief({ pendingPrompt: "続けますか?", pendingInputKind: "yesNo", pendingOptions: options }),
      events,
    );
    expect(model).toEqual({ prompt: "続けますか?", kind: "yesNo", options, canSend: true });
  });

  it("falls back to the unresolved question in the event stream", () => {
    const events = [envelope({
      type: "question",
      prompt_event_id: "prompt-1",
      provider_call_id: "call-1",
      prompt: "上書きしますか?",
      kind: "yesNo",
      options,
    })];
    expect(questionModel(brief({ pendingPrompt: null }), events)).toEqual({
      prompt: "上書きしますか?",
      kind: "yesNo",
      options,
      canSend: true,
    });
  });

  it("ignores a question that was already resolved", () => {
    const events = [
      envelope({ type: "question", prompt_event_id: "p1", provider_call_id: "c1", prompt: "?", kind: "yesNo", options }),
      envelope({ type: "questionResolved", prompt_event_id: "p1", provider_call_id: "c1" }),
    ];
    expect(questionModel(brief({ pendingPrompt: null }), events)).toBeNull();
    expect(questionModel(undefined, undefined)).toBeNull();
  });

  it("marks canSend false when the prompt identity is missing (fail-closed)", () => {
    const withPrompt = { pendingPrompt: "続けますか?", pendingOptions: options };
    expect(questionModel(brief({ ...withPrompt, promptEventId: null }), [])?.canSend).toBe(false);
    expect(questionModel(brief({ ...withPrompt, promptHash: null }), [])?.canSend).toBe(false);
    expect(canSendIntervention(brief({ promptEventId: null }))).toBe(false);
    expect(canSendIntervention(undefined)).toBe(false);
    expect(canSendIntervention(brief())).toBe(true);
  });

  it.each([
    ["claude", null, []], ["claude-codex", null, []], ["codex", "choice", []], ["codex", "choice", options], ["codex", "permission", []],
  ] as const)("never types an answer into the list %s asks with (%s, %o)", async (agentKind, pendingInputKind, pendingOptions) => {
    const asked = brief({ agentKind, pendingInputKind, pendingOptions: [...pendingOptions],
      pendingPrompt: "どの並びにしますか？", promptEventId: "question:call-1" });
    expect(canSendIntervention(asked)).toBe(false);
    expect(questionModel(asked, [])).toMatchObject({ prompt: "どの並びにしますか？", canSend: false });
    invokeMock.mockReset();
    useInterventionFeedbackStore.getState().reset();
    await expect(runIntervention(asked, { type: "replyText", text: "3番で" })).resolves.toEqual({ type: "rejectedBeforeWrite", reason: "screen_list" });
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("runIntervention", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useInterventionFeedbackStore.getState().reset();
    useLiveBriefStore.getState().reset();
  });

  it("marks the target of a question button or number key before transport", async () => {
    const humanSent = await import("../../src/lib/humanSent");
    const note = vi.spyOn(humanSent, "noteHumanSent").mockImplementation(() => {});
    try {
      invokeMock.mockRejectedValue(new Error("offline"));
      await chooseOption(brief({ operationalState: "needsHuman" }), "yes");
      expect(note).toHaveBeenCalledExactlyOnceWith("pty-1", "agent-1");
      expect(note).toHaveBeenCalledBefore(invokeMock);
    } finally {
      note.mockRestore();
    }
  });

  it("says why an unproven conversation was not answered", async () => {
    const { interventionResultText } = await import("../../src/components/dashboard/interventionRouting");
    expect(interventionResultText({ type: "rejectedBeforeWrite", reason: "agent_identity" }))
      .toBe("送っていません: このタブの会話を確かめられません。端末で答えてください");
  });

  it("never writes when the prompt identity is missing", async () => {
    const result = await runIntervention(brief({ promptEventId: null }), { type: "choose", optionId: "yes" });
    expect(result).toEqual({ type: "rejectedBeforeWrite", reason: "target_missing" });
    expect(invokeMock).not.toHaveBeenCalled();
  });

  // conflict は「対象が変わったので送っていない」だけ。カードを消す・brief を
  // 書き換えるといった状態変更をルーティング層でやらない (再送も撃たない)。
  it("keeps the brief untouched on conflict and does not retry", async () => {
    const target = brief({ operationalState: "needsHuman", pendingPrompt: "続けますか?" });
    useLiveBriefStore.getState().applyBrief(target);
    const conflict: InterventionResult = { type: "conflict", reason: "pty_input_revision", latestBrief: null };
    invokeMock.mockResolvedValue(conflict);

    const result = await runIntervention(target, { type: "choose", optionId: "yes" });

    expect(result).toEqual(conflict);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(useLiveBriefStore.getState().briefsBySession["pty-1"]).toBe(target);
    expect(resolveComposerRoute(useLiveBriefStore.getState().briefsBySession["pty-1"], true))
      .toEqual({ kind: "intervention" });
    expect(questionModel(useLiveBriefStore.getState().briefsBySession["pty-1"], [])?.prompt).toBe("続けますか?");
  });

  it("records the result per target and clears the in-flight flag", async () => {
    const target = brief({ operationalState: "needsHuman" });
    invokeMock.mockResolvedValue({ type: "confirmed", matchedEventId: "e9" });

    const result = await runIntervention(target, { type: "replyText", text: "続けて" });

    expect(result).toEqual({ type: "confirmed", matchedEventId: "e9" });
    const state = useInterventionFeedbackStore.getState();
    const key = "pty-1:inst-1:1:agent-1";
    expect(state.resultByTarget[key]).toEqual({ type: "confirmed", matchedEventId: "e9" });
    expect(state.inFlightByTarget[key]).toBe(false);
  });

  it("reports a transport failure as rejected-before-write instead of resending", async () => {
    invokeMock.mockRejectedValue(new Error("ipc down"));
    const result = await runIntervention(brief(), { type: "choose", optionId: "yes" });
    expect(result).toEqual({ type: "rejectedBeforeWrite", reason: "transport" });
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });
});
