// @vitest-environment jsdom

import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TrialTranscript } from "../../src/components/dashboard/TrialTranscript";
import { findTrialItems, reconcileTrialConversation, type TrialItem } from "../../src/lib/agentWireConversation";
import { combineTrialHistory, projectTrialHistory } from "../../src/lib/trialHistory";
import type { WireConversationStatus, WireHistoryBoundary, WireNotice } from "../../src/lib/agentWireTypes";

const reference = { tabId: "sample-tab", threadId: "sample-thread", subscriptionId: "sample-sub", generation: "sample-child" };
const turnId = "sample-turn";
const location = { ...reference, turnId };
const preferences = { model: null, effort: null, mode: null };
const status: WireConversationStatus = {
  conversation: reference, cwd: "/fixture", sequence: "3", activity: "ready", pending: [],
  activeTurnId: null, lastTurn: null, replay: null, snapshotText: [], snapshotNotices: [],
  snapshotOmitted: false, tokenUsage: null, configuration: {
    requested: preferences, effective: preferences, source: null, requestState: null, observedTurnId: null,
  },
};
const line = (payload: object, type = "response_item") => JSON.stringify({ type, payload }) + "\n";
const message = (text: string, id?: string) => line({ type: "message", role: "assistant", content: [{ text }], id });

function render(history: { start: string; text: string }[], items: TrialItem[] = [], liveAfter = "3", sealed?: WireHistoryBoundary) {
  const last = history.at(-1);
  const boundary = { fixedEnd: (BigInt(last?.start ?? "0") + BigInt(new TextEncoder().encode(last?.text ?? "").length)).toString(),
    liveAfter, subscriptionId: reference.subscriptionId };
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<TrialTranscript {...{
    history, items, boundary: sealed ?? boundary, subscriptionId: reference.subscriptionId, omitted: false,
  }} />);
  return Array.from(host.querySelectorAll("article"));
}

it("C2CR-006 joins a valid UTF-8 message split at a 64 KiB history boundary", () => {
  const full = message("x".repeat(66000) + "end-of-large-record");
  const pages = [{ start: "0", text: full.slice(0, 65536) }, { start: "65536", text: full.slice(65536) }];
  expect(render(pages.slice(0, 1))).toHaveLength(0);
  const rows = render(pages);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.textContent).toContain("end-of-large-record");
});

it("C2CR-007 merges a saved item with the same live item and preserves a later identical message", () => {
  const saved = line({ turn_id: turnId }, "turn_context") + message("same text", "item-a");
  const notices: WireNotice[] = [
    { ...location, kind: "messageCompleted", itemId: "item-a", sequence: "2", role: "assistant", text: "same text" },
    { ...location, kind: "messageCompleted", itemId: "item-b", sequence: "4", role: "assistant", text: "same text" },
  ];
  const items = reconcileTrialConversation(undefined, { ...status, sequence: "4", snapshotNotices: notices }).items;
  expect(render([{ start: "0", text: saved }], items)).toHaveLength(2);
});

it("C2FR-005 joins the anonymous archive row to its sealed live occurrence", () => {
  const saved = message("same-event");
  const end = String(new TextEncoder().encode(saved).length);
  const notes: WireNotice[] = [
    { ...location, kind: "messageCompleted", itemId: "first", sequence: "2", role: "assistant", text: "same-event" },
    { ...location, kind: "messageCompleted", itemId: "later", sequence: "4", role: "assistant", text: "same-event" },
  ];
  const items = reconcileTrialConversation(undefined, { ...status, sequence: "4", snapshotNotices: notes }).items;
  const archive = [{ start: "0", text: saved }];
  const boundary = { fixedEnd: end, liveAfter: "3", subscriptionId: reference.subscriptionId,
    archiveMatches: [{ start: "0", end, sequence: "2" }] };
  expect(render(archive, items.slice(0, 1), "3", boundary)).toHaveLength(1);
  const rendered = render(archive, items, "3", boundary);
  expect(rendered).toHaveLength(2);
  expect(rendered.every(row => row.textContent?.includes("same-event"))).toBe(true);
  expect(findTrialItems(combineTrialHistory(projectTrialHistory(archive), items, boundary,
    reference.subscriptionId, false), "same-event")).toHaveLength(2);
  expect(render(archive, items)).toHaveLength(3);
});

it("C2CR-008 puts snapshot text before a later tool result and keeps its first position", () => {
  const tool: WireNotice = { ...location, kind: "toolCompleted", itemId: "tool", sequence: "2",
    tool: { name: "commandExecution", status: null, command: "sample command", output: null, cwd: null, exitCode: null, changes: [] } };
  const text = { itemId: "message", turnId, sequence: "3", position: "1", role: "user" as const, text: "first words",
    completed: true, truncated: false };
  const result = reconcileTrialConversation(undefined, { ...status, snapshotNotices: [tool], snapshotText: [text] });
  expect(result.items.map(row => row.position)).toEqual(["1", "2"]);
  expect(result.items[0]?.text).toBe("first words");
});

it("C2CR-022 displays saved tool activity and output in a stopped conversation", () => {
  const saved = message("saved message") + line({ type: "function_call", name: "sample_tool", call_id: "call-a", arguments: "{}" })
    + line({ type: "function_call_output", call_id: "call-a", output: "sample tool output" })
    + line({ type: "patch_apply_end", call_id: "call-b", success: true, changes: {
      "notes/sample.txt": { type: "add", content: "Sample" },
    } }, "event_msg");
  const rows = render([{ start: "0", text: saved }]);
  expect(rows).toHaveLength(3);
  expect(rows[1]?.textContent).toContain("sample_tool");
  expect(rows[1]?.textContent).toContain("sample tool output");
  expect(rows[2]?.textContent).toContain("notes/sample.txt");
});

it("C2CR-023 names standard waits and labels cooperating agents without exposing their IDs", () => {
  const notes: WireNotice[] = [
    { ...location, kind: "toolCompleted", itemId: "tool", sequence: "1",
      tool: { name: "sleep", status: null, command: null, output: null, cwd: null, exitCode: null, changes: [] } },
    { ...location, kind: "subagent", itemId: "wait", sequence: "2", action: "wait", status: "completed", agents: ["sample-child-id"] },
  ];
  const rows = render([], reconcileTrialConversation(undefined, { ...status, snapshotNotices: notes }).items);
  expect(rows[0]?.textContent).toContain("待機");
  expect(rows[0]?.textContent).not.toContain("sleep");
  expect(rows[1]?.textContent).toContain("サブエージェント 1");
  expect(rows[1]?.textContent).not.toContain("sample-child-id");
});
