import { expect, it } from "vitest";
import { applyTrialNotice, reconcileTrialConversation } from "../../src/lib/agentWireConversation";
import type { WireConversationStatus, WireNotice } from "../../src/lib/agentWireTypes";

// C3f1 stage review, round 1, F1A-03 (screen side): a completion whose full text is empty on purpose
// (`cleared: true`) replaces what was shown with nothing; an empty `text` without it carried no text, and
// what was shown stays.
const ref = { tabId: "trial-tab", threadId: "sample-thread", generation: "child", subscriptionId: "current-subscription" };
const prefs = { model: null, effort: null, mode: null };
const status: WireConversationStatus = {
  conversation: ref, cwd: "/fixture", sequence: "10", activity: "turning", activeTurnId: "t1", lastTurn: null,
  pending: [], snapshotText: [], snapshotNotices: [], snapshotOmitted: false, replay: null,
  configuration: { requested: prefs, effective: prefs, source: null, requestState: null, observedTurnId: null },
  tokenUsage: null,
};
const notice = (sequence: number, fields: object) => ({ generation: ref.generation, threadId: ref.threadId,
  subscriptionId: ref.subscriptionId, turnId: "t1", sequence: String(sequence), ...fields }) as WireNotice;

function finish(completion: object) {
  let state = reconcileTrialConversation(undefined, status);
  state = applyTrialNotice(state, notice(11, { kind: "messageDelta", itemId: "m", text: "途中の本文" }));
  state = applyTrialNotice(state, notice(12, { kind: "messageCompleted", itemId: "m", role: "assistant", ...completion }));
  return state.items[0]!;
}

it("F1A-03 empties the shown text when the completion says its full text is empty on purpose", () => {
  const item = finish({ text: "", cleared: true });
  expect([item.text, item.complete, item.truncated]).toEqual(["", true, false]);
});

it("F1A-03 keeps the shown text when the completion carried no text", () => {
  const item = finish({ text: "" });
  expect([item.text, item.complete]).toEqual(["途中の本文", true]);
  expect(finish({ text: "確定した全文" }).text).toBe("確定した全文");
  expect(finish({ text: "確定した全文", cleared: false }).text).toBe("確定した全文");
});
