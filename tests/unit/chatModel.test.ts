import { describe, expect, it } from "vitest";

import {
  toChatMessages,
  toChatTranscriptRows,
  userTurnIndexFromTops,
  userTurnLabelFrom,
  userTurnsFromRows,
} from "../../src/components/dashboard/chatModel";
import type { SemanticEvent, SemanticEventEnvelope } from "../../src/lib/livebrief";

let sequence = 0;
function envelope(kind: SemanticEvent): SemanticEventEnvelope {
  sequence += 1;
  return { eventId: `e${sequence}`, sourceRevision: sequence, occurredAt: sequence * 1_000, sourceByteStart: 0, sourceByteEnd: 1, kind };
}

describe("toChatMessages", () => {
  it("maps visible event roles and preserves source ordering", () => {
    const messages = toChatMessages([
      envelope({ type: "userMessage", kind: "answer", text: "yes", digest: "d" }),
      envelope({ type: "question", prompt_event_id: "p", provider_call_id: "c", prompt: "Continue?", kind: "choice", options: [] }),
      envelope({ type: "error", fingerprint: "f", text: "failed" }),
    ]);
    expect(messages.map((message) => message.role)).toEqual(["user", "question", "error"]);
    expect(messages.map((message) => message.text)).toEqual(["yes", "Continue?", "failed"]);
  });

  it("merges only consecutive agent messages using the first id and final timestamp", () => {
    const first = envelope({ type: "agentMessage", text: "first" });
    const second = envelope({ type: "agentMessage", text: "second" });
    expect(toChatMessages([first, second])).toEqual([{ id: first.eventId, role: "assistant", text: "first\n\nsecond", at: second.occurredAt }]);
  });

  it("keeps an agent message written after tool work as its own bubble below the tool group", () => {
    const before = envelope({ type: "agentMessage", text: "調べます" });
    const start = envelope({ type: "toolStart", call_id: "c", tool: "Read", target: "a.ts" });
    const end = envelope({ type: "toolEnd", call_id: "c", tool: "Read", target: "a.ts", ok: true, summary: null });
    const after = envelope({ type: "agentMessage", text: "結論です" });
    expect(toChatMessages([before, start, end, after])).toEqual([
      { id: before.eventId, role: "assistant", text: "調べます", at: before.occurredAt },
      { id: after.eventId, role: "assistant", text: "結論です", at: after.occurredAt },
    ]);
    // The transcript shows it in source order: text, tools, then the newest text at the tail.
    expect(toChatTranscriptRows([before, start, end, after]).map((row) => row.kind === "message" ? row.message.text : `tools:${row.tools.length}`))
      .toEqual(["調べます", "tools:1", "結論です"]);
  });


  it("leaves failed tools and test results out of a conversation, but not other errors", () => {
    const end = envelope({ type: "toolEnd", call_id: "c", tool: "Bash", target: null, ok: false, summary: "exit 1" });
    const sameRecord = { sourceByteStart: end.sourceByteStart, sourceByteEnd: end.sourceByteEnd };
    const failed = { ...envelope({ type: "error", text: "Bash: exit 1" }), ...sameRecord };
    const tests = { ...envelope({ type: "testResult", pass: 3, fail: 2 }), ...sameRecord };
    const other = { ...envelope({ type: "error", text: "読めない" }), sourceByteStart: end.sourceByteEnd + 1 };
    const events = [end, tests, failed, other];
    const texts = (includeTools: boolean) => toChatTranscriptRows(events, "claude", includeTools)
      .map(row => row.kind === "message" ? row.message.text : "tools");
    expect(texts(false)).toEqual(["読めない"]);
    expect(texts(true)).toEqual(["テスト結果: 2件失敗、3件成功", "Bash: exit 1", "読めない"]);
  });

  it("joins Grok streaming chunks verbatim while keeping tool boundaries", () => {
    const first = envelope({ type: "agentMessage", text: "hel" });
    const second = envelope({ type: "agentMessage", text: "lo world" });
    const tool = envelope({ type: "toolStart", call_id: "c", tool: "Read", target: null });
    const third = envelope({ type: "agentMessage", text: "after tool" });
    expect(toChatMessages([first, second], "grok")[0].text).toBe("hello world");
    expect(toChatTranscriptRows([first, second, tool, third], "grok").map((row) => row.kind === "message" ? row.message.text : "tools"))
      .toEqual(["hello world", "tools", "after tool"]);
  });

  it("keeps non-rendered event boundaries and stable user ids", () => {
    for (const boundary of [
      envelope({ type: "questionResolved", prompt_event_id: "q", provider_call_id: "c" }),
      envelope({ type: "fileChange", path: "a", change: "modified" }),
      envelope({ type: "testResult", pass: 1, fail: 0 }),
    ]) {
      const user = envelope({ type: "userMessage", kind: "taskStart", text: "task", digest: "d" });
      const before = envelope({ type: "agentMessage", text: "before" });
      const after = envelope({ type: "agentMessage", text: "after" });
      const rows = toChatTranscriptRows([user, before, boundary, after]);
      expect(userTurnsFromRows(rows)[0].id).toBe(user.eventId);
      expect(rows.filter((row) => row.kind === "message")).toHaveLength(3);
    }
  });

  it("excludes timeline-only events and handles empty input", () => {
    expect(toChatMessages([])).toEqual([]);
    expect(toChatMessages([
      envelope({ type: "toolStart", call_id: "c", tool: "Read", target: null }),
      envelope({ type: "toolEnd", call_id: "c", tool: "Read", target: null, ok: true, summary: null }),
      envelope({ type: "testResult", pass: 1, fail: 0 }),
      envelope({ type: "fileChange", path: "a", change: "modified" }),
      envelope({ type: "questionResolved", prompt_event_id: "p", provider_call_id: "c" }),
    ])).toEqual([]);
  });

  it("folds consecutive tool executions into one group keyed by the first event", () => {
    const first = envelope({ type: "toolStart", call_id: "one", tool: "Read", target: "a.ts" });
    const firstEnd = envelope({ type: "toolEnd", call_id: "one", tool: "Read", target: "a.ts", ok: true, summary: "first" });
    const second = envelope({ type: "toolStart", call_id: "two", tool: "Search", target: "b.ts" });
    const secondEnd = envelope({ type: "toolEnd", call_id: "two", tool: "Search", target: "b.ts", ok: false, summary: "second" });
    expect(toChatTranscriptRows([first, firstEnd, second, secondEnd])).toEqual([
      { kind: "toolGroup", id: first.eventId, tools: [
        { id: first.eventId, tool: "Read", target: "a.ts", ok: true, summary: "first" },
        { id: second.eventId, tool: "Search", target: "b.ts", ok: false, summary: "second" },
      ] },
    ]);
  });

  it("keeps user messages and questions as visible row boundaries", () => {
    const first = envelope({ type: "toolStart", call_id: "one", tool: "Read", target: null });
    const user = envelope({ type: "userMessage", kind: "answer", text: "continue", digest: "d" });
    const second = envelope({ type: "toolStart", call_id: "two", tool: "Search", target: null });
    const question = envelope({ type: "question", prompt_event_id: "p", provider_call_id: "c", prompt: "Continue?", kind: "choice", options: [] });
    expect(toChatTranscriptRows([first, user, second, question]).map((row) => row.kind === "message" ? [row.kind, row.message.role] : [row.kind, row.tools.length])).toEqual([
      ["toolGroup", 1], ["message", "user"], ["toolGroup", 1], ["message", "question"],
    ]);
  });

  it("retains stable event-id disclosure keys when later events arrive", () => {
    const first = envelope({ type: "toolStart", call_id: "one", tool: "Read", target: null });
    const second = envelope({ type: "toolStart", call_id: "two", tool: "Search", target: null });
    const before = toChatTranscriptRows([first]);
    const after = toChatTranscriptRows([first, second]);
    expect(before[0]).toMatchObject({ kind: "toolGroup", id: first.eventId });
    expect(after[0]).toMatchObject({ kind: "toolGroup", id: first.eventId, tools: [{ id: first.eventId }, { id: second.eventId }] });
  });
});

describe("user turn helpers", () => {
  it("normalizes newlines and control characters the same way as terminal labels", () => {
    expect(userTurnLabelFrom("実装して\n確認して\t今すぐ")).toBe("実装して 確認して 今すぐ");
  });

  it("collects only user messages in source order", () => {
    const userA = envelope({ type: "userMessage", kind: "answer", text: "one", digest: "d1" });
    const agent = envelope({ type: "agentMessage", text: "reply" });
    const userB = envelope({ type: "userMessage", kind: "taskStart", text: "two", digest: "d2" });
    const turns = userTurnsFromRows(toChatTranscriptRows([userA, agent, userB]));
    expect(turns.map((turn) => turn.text)).toEqual(["one", "two"]);
  });

  it("points at the last turn when following the bottom, otherwise the last top at or above the container", () => {
    const tops = [10, 40, 80];
    const topAt = (index: number) => tops[index];
    expect(userTurnIndexFromTops(tops.length, 0, true, topAt)).toBe(2);
    expect(userTurnIndexFromTops(tops.length, 40, false, topAt)).toBe(1);
    expect(userTurnIndexFromTops(tops.length, 5, false, topAt)).toBe(0);
    expect(userTurnIndexFromTops(0, 0, false, topAt)).toBe(-1);
  });
});
