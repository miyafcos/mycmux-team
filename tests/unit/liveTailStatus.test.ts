import { afterEach, beforeEach, expect, it } from "vitest";
import { liveTailStatus, trustedLiveTailAttentionKey } from "../../src/lib/liveTail/status";
import { __resetPtyReadGenerationsForTests, invalidatePtyReads, observePtyEpoch, replacePtyReadOwners } from "../../src/lib/ptyReadGeneration";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";

const owner = Symbol("trusted-attention-test");
beforeEach(() => {
  __resetPtyReadGenerationsForTests(); useSessionAttentionStore.getState().resetForTests();
  replacePtyReadOwners(owner, new Set(["session"]));
  useSessionAttentionStore.setState({ attentionBySession: { session: {
    sessionId: "session", sessionEpoch: 17, sessionRevision: 1, attentionId: "attention", kind: "input",
    detail: null, uiState: "waiting", stateSince: 1_800_000_000_000, occurrenceOrder: 1,
  } } });
});
afterEach(() => { useSessionAttentionStore.getState().resetForTests(); __resetPtyReadGenerationsForTests(); });
it("keys matching accepted attention", () => {
  observePtyEpoch("session", 17);
  expect(trustedLiveTailAttentionKey("session")).toBeTruthy();
});
it("does not trust attention before a conversation epoch is known", () => {
  __resetPtyReadGenerationsForTests(); replacePtyReadOwners(owner, new Set(["session"]));
  expect(trustedLiveTailAttentionKey("session")).toBeNull();
});
it("does not trust attention from a different conversation epoch", () => {
  observePtyEpoch("session", 18);
  expect(trustedLiveTailAttentionKey("session")).toBeNull();
});
it("does not trust attention when the read generation is unavailable", () => {
  observePtyEpoch("session", 17); invalidatePtyReads("session");
  expect(trustedLiveTailAttentionKey("session")).toBeNull();
});
it("has no key when accepted attention is absent", () => {
  observePtyEpoch("session", 17); useSessionAttentionStore.setState({ attentionBySession: {} });
  expect(trustedLiveTailAttentionKey("session")).toBeNull();
});
it.each([
  ["working", {}, "working"],
  ["background", {}, "working"],
  ["needs_answer", {}, "waiting"],
  ["needs_answer", { turn_active: false, ask: { blocking: false } }, "idle"],
  ["needs_answer", { turn_active: true, ask: { blocking: false } }, "working"],
  ["limit", {}, "idle"],
  ["limit", { needs_you: false }, "idle"],
  ["error", {}, "idle"],
  ["cut", {}, "idle"],
  ["error", { needs_you: false }, "idle"],
  ["ended", {}, "idle"],
  ["unknown", {}, "unknown"],
  ["working", { done_marked: true }, "idle"],
  ["working", { dormant: true }, "idle"],
] as const)("reads the row's status from the seat, not from the notification: %s %o", (kind, over, expected) => {
  observePtyEpoch("session", 17);
  useSessionAttentionStore.setState({ seatBySession: { session: sampleSeat(kind, over as never) } });
  expect(liveTailStatus("session")).toBe(expected);
});
it("has no status while the backend has not named the conversation", () => {
  observePtyEpoch("session", 17);
  expect(liveTailStatus("session")).toBeUndefined();
});
it("uses the backend seat across process changes without trusting old output", () => {
  observePtyEpoch("session", 18);
  useSessionAttentionStore.setState({ seatBySession: { session: sampleSeat("working") } });
  expect(liveTailStatus("session")).toBe("working");
  expect(trustedLiveTailAttentionKey("session")).toBeNull();
});
