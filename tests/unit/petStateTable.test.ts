import { beforeEach, describe, expect, it } from "vitest";
import { classifyPetTier, type PetTier } from "../../src/lib/petState";
import { isAttentionUnseen, summarizeUnseenAttention, useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { aggregatePetTier } from "../../src/lib/petState";
import { PET_TEST_NOW, petFeedSession, type PetFeedOptions } from "../fixtures/petFeed";

beforeEach(() => useSessionAttentionStore.getState().resetForTests());

const rows: { name: string; feed: PetFeedOptions; tier: PetTier }[] = [
  { name: "a question calls", feed: { kind: "input" }, tier: "calling" },
  { name: "an approval calls", feed: { kind: "approval" }, tier: "calling" },
  { name: "the usage limit is stuck", feed: { kind: "rate_limited" }, tier: "stuck" },
  { name: "an error is stuck", feed: { kind: "error" }, tier: "stuck" },
  { name: "an unopened reply is ready", feed: { kind: "done", activity: "streaming", lastOutputAt: PET_TEST_NOW - 1_000 }, tier: "ready" },
  { name: "a running reply is working", feed: { activity: "running_silent", lastOutputAt: PET_TEST_NOW - 120_000 }, tier: "working" },
  { name: "an idle conversation rests despite recent output", feed: { activity: "idle", lastOutputAt: PET_TEST_NOW - 1_000 }, tier: "resting" },
];

describe("pet tiers through the session feed", () => {
  it.each(rows)("$name", ({ feed, tier }) => {
    const session = petFeedSession("session", 1, feed);
    useSessionAttentionStore.getState().applySnapshot({ server_epoch: "pet-test-server", seq: 1, sessions: [session] });
    expect(classifyPetTier({ seat: useSessionAttentionStore.getState().seatBySession.session })).toBe(tier);
  });
});

describe("limits of the pet", () => {
  it("one unresolved question outranks thirty working sessions", () => {
    expect(aggregatePetTier(["calling", ...Array<PetTier>(30).fill("working")])).toBe("calling");
  });

  it("unread done is shown by the pet but is absent from the blocking ring", () => {
    useSessionAttentionStore.getState().applySnapshot({
      server_epoch: "review", seq: 1, sessions: [petFeedSession("session", 1, { kind: "done" })],
    });
    const state = useSessionAttentionStore.getState();
    const attention = state.attentionBySession.session;
    expect(isAttentionUnseen("tab", attention, state.seenAttentionByTab)).toBe(true);
    expect(summarizeUnseenAttention([{ id: "tab", sessionId: "session" }], state.attentionBySession, state.seenAttentionByTab)).toEqual({ count: 0, category: null });
    expect(classifyPetTier({ seat: state.seatBySession.session })).toBe("ready");
  });
});
