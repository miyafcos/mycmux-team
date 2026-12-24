import { expect, it } from "vitest";
import type { TrialItem } from "../../src/lib/agentWireConversation";
import { combineTrialHistory, projectTrialHistory } from "../../src/lib/trialHistory";
import type { WireHistoryRecord } from "../../src/lib/agentWireTypes";

type Case = "one" | "forty" | "mid-turn" | "during read" | "same twice" | "steer"
  | "unsaved search" | "unsaved tail" | "legacy" | "unrelated" | "split marker";
type Stage = "disconnected" | "resumed" | "sent" | "moved" | "earlier";
const cases: Case[] = ["one", "forty", "mid-turn", "during read", "same twice", "steer",
  "unsaved search", "unsaved tail", "legacy", "unrelated", "split marker"];
const stages: Stage[] = ["disconnected", "resumed", "sent", "moved", "earlier"];

// Use the identifier shapes from 0.177.4. A response_item has both a stored id
// and, separately, a turn. A user notification gets its own id from item_completed.
function sample(which: Case, stage: Stage) {
  const records: WireHistoryRecord[] = [];
  const live: TrialItem[] = [];
  const expected: string[] = [];
  let offset = 0;
  let cut = 0;
  let split = 0;
  const row = (type: string, payload: Record<string, unknown>) => {
    const start = String(offset);
    offset += 100;
    records.push({ start, end: String(offset), row: { type, payload } });
  };
  const uuid = (n: number) => "01a29c1e-108b-7404-bf02-" + String(n).padStart(12, "0");
  const notification = (turn: string, id: string, role: TrialItem["role"], text: string) => {
    const sequence = String(live.length + 1);
    live.push({ id: JSON.stringify([turn, id]), role, text, position: sequence, sequence, title: "",
      complete: true, truncated: false, details: [] });
  };
  const turns = which === "forty" ? 40 : which === "same twice" ? 2 : 1;
  const more = stage === "earlier";
  for (let i = 1; i <= turns; ++i) {
    const turn = uuid(i * 100);
    const metadata = { internal_chat_message_metadata_passthrough: { turn_id: turn } };
    const nested = which === "legacy" ? {} : metadata;
    if (which === "forty" && i === 26 && !more) {
      cut = records.length;
    }
    row("event_msg", { type: "task_started", turn_id: turn });
    row("turn_context", { turn_id: turn });
    const question = (n: number) => {
      const text = which === "same twice" || which === "steer" ? "again" : "question " + i;
      const id = uuid(i * 100 + n);
      row("response_item", { type: "message", role: "user", id: "msg_" + uuid(i * 100 + n + 1), content: text, ...nested });
      if (which === "split marker") split = records.length;
      if (which !== "legacy") row("event_msg", { type: "item_completed", turn_id: turn, item: { type: "UserMessage", id } });
      notification(turn, id, "user", text);
      expected.push("user:" + text);
    };
    question(1);
    const call = "call_" + i;
    const kind = i % 2 ? "custom_tool_call" : "function_call";
    row("response_item", { type: kind, id: (i % 2 ? "ctc_" : "fc_") + i, call_id: call,
      name: i % 2 ? "apply_patch" : "exec_command", ...nested });
    row("response_item", { type: kind + "_output", id: "item_return_" + i, call_id: call, output: "output " + i, ...nested });
    notification(turn, call, "detail", "output " + i);
    expected.push("detail:output " + i);
    if (which === "unsaved search") {
      notification(turn, "web-1", "detail", "search A");
      notification(turn, "web-2", "detail", "search B");
      expected.push("detail:search A", "detail:search B");
    }
    const count = which === "mid-turn" ? 45 : which === "steer" ? 2 : 1;
    for (let part = 1; part <= count; part++) {
      if (which === "mid-turn" && part === 16 && !more) {
        cut = records.length;
      }
      if (which === "steer" && part === 2) question(3);
      const id = "item_" + i + "_" + part;
      const text = "reply " + i + "." + part;
      row("response_item", { type: "message", id, role: "assistant", content: text, ...nested });
      notification(turn, id, "assistant", text);
      expected.push("assistant:" + text);
    }
    row("event_msg", { type: "task_complete", turn_id: turn });
  }
  if (which === "unrelated") {
    live.length = 0;
    notification("another", "item_1_1", "assistant", "other turn");
    expected.push("assistant:other turn");
  }
  if (which === "unsaved tail") {
    notification("unsaved", uuid(5010), "user", "pending");
    expected.push("user:pending");
  }
  if (stage === "sent") {
    notification("next", uuid(6010), "user", "new");
    notification("next", "item_new", "assistant", "done");
    expected.push("user:new", "assistant:done");
  }
  const pages = split ? [{ start: "0", records: records.slice(0, split) },
    { start: String(split * 100), records: records.slice(split) }] : [{ start: String(cut * 100), records: records.slice(cut) }];
  const saved = projectTrialHistory(pages);
  const boundary = { fixedEnd: String(offset), subscriptionId: stage === "disconnected" ? "archive" : "s",
    liveAfter: which === "during read" || stage === "resumed" ? "0" : String(live.length) };
  return { saved, live, boundary, subscription: stage === "moved" ? "other" : "s", expected };
}

it.each(cases.flatMap(which => stages.map(stage => ({ which, stage }))))(
  "shows each recorded and unsaved item once in order for $which when $stage", ({ which, stage }) => {
    const { saved, live, boundary, subscription, expected } = sample(which, stage);
    const shown = combineTrialHistory(saved, live, boundary, subscription, false);
    expect(shown.map(item => item.role + ":" + item.text)).toEqual(expected);
    if (which === "one") {
      expect(saved.map(item => item.nativeId)).toEqual(["01a29c1e-108b-7404-bf02-000000000101", "call_1", "item_1_1"]);
    }
  },
);

const openTurn = "01a29c1e-108b-7404-bf02-000000000201";
const changeId = "call_patch_201";
const change = { type: "event_msg", payload: { type: "patch_apply_end", call_id: changeId, success: true,
  changes: { "sample.txt": { type: "update", unified_diff: "+one" } } } };
const reply = { type: "response_item", payload: { type: "message", role: "assistant", id: "msg_part",
  content: "working", turn_id: openTurn } };
const unfinished = (rows: unknown[]) => projectTrialHistory([{ start: "500", records: rows.map((row, index) =>
  ({ start: String(500 + index * 100), end: String(600 + index * 100), row })) }]);
const fileNotice = (turn: string, diff = "+one"): TrialItem => ({
  id: JSON.stringify([turn, changeId]), role: "detail", position: "2", sequence: "3",
  title: "ファイルの変更", details: ["変更 sample.txt", diff], text: "", complete: true, truncated: false,
  tool: { kind: "file", command: null, exitCode: null, status: "completed", paths: ["sample.txt"] },
});
const replyNotice: TrialItem = {
  id: JSON.stringify([openTurn, "msg_part"]), role: "assistant", text: "working", title: "",
  position: "1", sequence: "1", complete: true, truncated: false, details: [],
};

it.each([false, true])("shows a patch once before the unfinished turn has an end (patch first: %s)", first => {
  const saved = unfinished(first ? [change, reply] : [reply, change]);
  const live = first ? [fileNotice(openTurn), replyNotice] : [replyNotice, fileNotice(openTurn)];
  const shown = combineTrialHistory(saved, live, undefined, undefined, false);
  expect(shown.map(item => item.id)).toEqual(saved.map(item => item.id));
  expect(saved.find(item => item.role === "detail")?.turnId).toBe(openTurn);
});

it("matches an isolated patch to one live file change with the same call and edits", () => {
  const saved = unfinished([change]);
  const shown = combineTrialHistory(saved, [fileNotice(openTurn)], undefined, undefined, false);
  expect(shown).toHaveLength(1);
  expect(shown[0]).toMatchObject({ id: saved[0]!.id, turnId: openTurn, details: ["変更 sample.txt", "+one"] });
  expect(saved[0]!.turnId).toBeUndefined();
});

it("keeps ambiguous, different and unrelated patches separate", () => {
  const patch = unfinished([change]);
  const live = [fileNotice("other"), fileNotice(openTurn)];
  expect(combineTrialHistory(patch, live, undefined, undefined, false)).toEqual([...patch, ...live]);
  const different = fileNotice(openTurn, "+two");
  expect(combineTrialHistory(patch, [different], undefined, undefined, false)).toEqual([...patch, different]);
  const repeated = unfinished([change, change]);
  expect(combineTrialHistory(repeated, [live[1]!], undefined, undefined, false)).toHaveLength(3);
  const known = unfinished([{ ...change, payload: { ...change.payload, turn_id: "other" } }]);
  expect(combineTrialHistory(known, [live[1]!], undefined, undefined, false)).toHaveLength(2);
  const mixed = unfinished([reply, change, { ...reply, payload: { ...reply.payload, turn_id: "other" } }]);
  expect(mixed[1]!.turnId).toBeUndefined();
  expect(combineTrialHistory(mixed, [live[1]!], undefined, undefined, false)).toHaveLength(4);
});
