import { describe, expect, it } from "vitest";
import { buildAskStripItems as build } from "../../src/components/dashboard/askStripModel";
import { ANSWER_SETTLES_MS } from "../../src/components/dashboard/interventionRouting";
import type { AskQuestionSessionState } from "../../src/stores/askQuestionStore";
import type { AskScreen } from "../../src/lib/askQuestionScan";
import type { SessionAttention } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";

const screen: AskScreen = {
  kind: "single",
  multiSelect: false,
  tabs: [],
  question: "Which layout do you prefer?",
  options: [{ index: 1, label: "Compact", current: true, role: "option" }],
};

const ask = (value: Partial<AskQuestionSessionState> = {}): AskQuestionSessionState => ({
  screen,
  scannedAt: 1,
  revision: 1,
  read: false,
  inFlight: false,
  confirmedStage: "idle",
  stopReason: null,
  drafts: {},
  draftChecked: {},
  confirmedKeys: [],
  ...value,
});

const buildAskStripItems = (sources: Parameters<typeof build>[0], now = 1) => build(sources, now);

describe("buildAskStripItems", () => {
  it("keeps unresolved brief questions and omits sessions without one", () => {
    const items = buildAskStripItems([
      { tabId: "a", sessionId: "a", label: "Alpha", brief: { pendingPrompt: "続けますか？", pendingInputKind: "freeText", pendingOptions: [], promptEventId: "event", promptHash: "hash" } as never, events: [] },
      { tabId: "b", sessionId: "b", label: "Beta", brief: undefined, events: [] },
    ]);
    expect(items).toEqual([{ tabId: "a", sessionId: "a", label: "Alpha", prompt: "続けますか？" }]);
  });

  it("drops a question as soon as it is answered, before the record says so", () => {
    const seen = (attention: Partial<SessionAttention>, answered?: string, now?: number) => buildAskStripItems([{
      tabId: "a", sessionId: "a", label: "Alpha", events: [],
      brief: { agentKind: "claude", pendingPrompt: "続けますか？", pendingInputKind: "choice", pendingOptions: [] } as never,
      attention: { attentionId: "one", ...attention } as SessionAttention,
      ask: ask({ screen: null, answered: answered ? { attentionId: answered, at: 1 } : null }),
    }], now).length;
    const waiting = { kind: "input", seat: sampleSeat("needs_answer") } as const;
    expect(seen(waiting)).toBe(1);
    expect(seen(waiting, "one")).toBe(0);
    // It did not arrive after all.
    expect(seen(waiting, "one", ANSWER_SETTLES_MS)).toBe(0);
    expect(seen(waiting, "one", 1 + ANSWER_SETTLES_MS)).toBe(1);
    expect(seen(waiting, "an earlier one")).toBe(1);
    expect(seen({ kind: "none", seat: sampleSeat("working") })).toBe(0);
  });

  it("does not go by a screen that was read before the session went on", () => {
    const seen = (kind: SessionAttention["kind"]) => buildAskStripItems([{ tabId: "a", sessionId: "a", label: "Alpha", brief: undefined, events: [],
      attention: { attentionId: "one", kind } as SessionAttention, ask: ask() }]).length;
    expect([seen("input"), seen("none"), seen("done"), seen("approval")]).toEqual([1, 0, 0, 0]);
  });

  it("returns an empty strip when every question is resolved", () => {
    expect(buildAskStripItems([{ tabId: "a", sessionId: "a", label: "Alpha", brief: undefined, events: [] }])).toEqual([]);
  });

  it("shows a screen-derived chip even when transcript data is empty", () => {
    const items = buildAskStripItems([
      { tabId: "c", sessionId: "c", label: "Claude", brief: undefined, events: [], ask: ask() },
    ]);
    expect(items).toEqual([{
      tabId: "c",
      sessionId: "c",
      label: "Claude",
      prompt: "Which layout do you prefer?",
    }]);
  });

  it("prefers the screen-derived prompt over a livebrief question", () => {
    const items = buildAskStripItems([
      {
        tabId: "a",
        sessionId: "a",
        label: "Alpha",
        brief: { pendingPrompt: "続けますか？", pendingInputKind: "freeText", pendingOptions: [], promptEventId: "event", promptHash: "hash" } as never,
        events: [],
        ask: ask(),
      },
    ]);
    expect(items[0]?.prompt).toBe("Which layout do you prefer?");
  });
});
