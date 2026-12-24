// @vitest-environment jsdom
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { WireNotice, WireText, WireTool, WireTranscriptEntry } from "../../src/lib/agentWireTypes";
import { refreshTrialWindow, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import raw from "../fixtures/claudeHistory.json";
import { acpStatus, bootOf, cleanup, mountConversation, notice, projectionOf, ref, type Mounted } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const boot = bootOf({ agents: { gemini: false, grok: false, claude: true }, available: ["codex", "claude"] });
type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: { file_path?: string } }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };
interface Frame {
  type: string;
  subtype?: string;
  uuid: string;
  parentUuid?: string;
  session_id?: string;
  user_message_uuids?: string[];
  message?: { id?: string; content: string | Block[] };
  event?: { type: string; message?: { id: string }; index?: number; delta?: { type: string; text?: string } };
  request?: { tool_name?: string; tool_use_id?: string };
  isCompactSummary?: boolean;
}
interface Capture {
  stream: { direction: "in" | "out"; frame: Frame }[];
  history: Frame[];
}
const runs = ["one", "forty", "tools30"] as const;
const captures = raw as unknown as Record<typeof runs[number], { initial: Capture; resumed: Capture }>
  & Record<"extra" | "plan" | "compact", { initial: Capture }>;
const blocks = (frame: Frame): Block[] => Array.isArray(frame.message?.content) ? frame.message.content : [];
const thread = (capture: Capture) => capture.stream.find(row => row.direction === "in" && row.frame.type === "user")!.frame.session_id!;

// Isolated CLI 2.1.355, loopback responses. Adapt only the observed frames at the native IPC boundary.
// Inputs, deltas and tool completions retain their own arrival order. No saved row is visible to this adapter.
function notifications(owner: ReturnType<typeof ref>, stream: Capture["stream"]): WireNotice[] {
  const events: WireNotice[] = [];
  let turn: string | null = null;
  let currentMessage = "";
  const answers = new Map<string, string>();
  const calls = new Map<string, { itemId: string; tool: WireTool }>();
  function send(body: Record<string, unknown>, turnId = turn) {
    events.push({ ...notice(owner.tabId, events.length + 1, body, turnId), ...owner });
  }
  function begin(uuid: string) {
    turn = uuid;
    answers.clear();
    calls.clear();
    send({ kind: "turnStarted" });
  }
  function answer(messageId: string, index: number) {
    const key = JSON.stringify([messageId, index]);
    const known = answers.get(key);
    if (known) return known;
    const itemId = "claude-text-" + answers.size;
    answers.set(key, itemId);
    send({ kind: "messageStarted", role: "assistant", itemId });
    return itemId;
  }

  for (const { direction, frame } of stream) {
    if (direction === "in" && frame.type === "user") {
      const added = Boolean(turn);
      if (!added) begin(frame.uuid);
      const itemId = (added ? "claude-add-" : "claude-user-") + frame.uuid;
      send({ kind: "messageStarted", itemId, role: "user" }, added ? null : frame.uuid);
      send({ kind: "messageCompleted", itemId, role: "user", text: frame.message!.content }, added ? null : frame.uuid);
    } else if (frame.type === "system" && frame.subtype === "init" && !turn) {
      begin(frame.user_message_uuids![0]!);
    } else if (frame.type === "stream_event") {
      const event = frame.event!;
      if (event.type === "message_start") currentMessage = event.message!.id;
      if (event.delta?.type === "text_delta" && event.delta.text) {
        send({ kind: "messageDelta", itemId: answer(currentMessage, event.index!), text: event.delta.text });
      }
    } else if (frame.type === "assistant") {
      for (const [index, part] of blocks(frame).entries()) {
        if (part.type === "text") {
          send({ kind: "messageCompleted", role: "assistant", itemId: answer(frame.message!.id!, index), text: part.text });
        } else if (part.type === "tool_use") {
          const name = [part.name, part.input.file_path].filter(Boolean).join(" ");
          const tool: WireTool = { name, status: "in_progress", command: null, cwd: null, output: null, exitCode: null, changes: [] };
          const call = { itemId: "claude-tool-" + calls.size, tool };
          calls.set(part.id, call);
          send({ kind: "toolStarted", ...call });
        }
      }
    } else if (frame.type === "user") {
      for (const result of blocks(frame)) {
        if (result.type !== "tool_result") continue;
        const { itemId, tool } = calls.get(result.tool_use_id)!;
        send({ kind: "toolCompleted", itemId, tool: { ...tool, status: result.is_error ? "failed" : "completed", output: result.content } });
      }
    } else if (frame.type === "result") {
      expect(frame.user_message_uuids).toContain(turn);
      send({ kind: "turnCompleted", status: "completed" });
      turn = null;
    }
  }
  return events;
}

// Separately project the recorded JSONL, including the different UUID of each result.
// Only the order of top-level records controls the expected positions. No live ids enter here.
function transcript(history: Frame[], hasAddition = false) {
  const rows: WireTranscriptEntry[] = [];
  const results = new Map<string, { parent?: string; status: string }>();
  for (const record of history) {
    if (record.type !== "user") continue;
    for (const result of blocks(record)) {
      if (result.type !== "tool_result") continue;
      results.set(result.tool_use_id, { parent: record.parentUuid, status: result.is_error ? "failed" : "completed" });
    }
  }
  let turnId = "";
  let tools = 0;
  let texts = 0;
  for (const row of history) {
    if (row.type === "user" && typeof row.message?.content === "string" && !row.isCompactSummary) {
      const added = hasAddition && !!turnId;
      turnId = row.uuid;
      tools = texts = 0;
      rows.push(added ? { kind: "user", text: row.message.content, itemId: "claude-add-" + row.uuid }
        : { kind: "user", text: row.message.content, turnId, itemId: "claude-user-" + row.uuid });
    } else if (row.type === "assistant") {
      for (const block of blocks(row)) {
        if (block.type === "text") {
          rows.push({ kind: "agent", text: block.text, turnId, itemId: "claude-text-" + texts++ });
        } else if (block.type === "tool_use") {
          const result = results.get(block.id)!;
          expect(result.parent).toBe(row.uuid);
          const line = block.name + (block.input.file_path ? " " + block.input.file_path : "");
          rows.push({ kind: "tool", line, status: result.status, turnId, itemId: "claude-tool-" + tools++ });
        }
      }
    }
  }
  return rows;
}

// A bounded status snapshot can overlap both the saved transcript and items already on screen.
function snapshot(events: WireNotice[]) {
  const snapshotText: WireText[] = [];
  const snapshotNotices: WireNotice[] = [];
  for (const event of events) {
    if (event.kind === "messageCompleted") {
      const { sequence, itemId, turnId, role, text } = event;
      const start = events.find(row => row.kind === "messageStarted" && row.turnId === turnId && row.itemId === itemId)!;
      snapshotText.push({ sequence, position: start.sequence, itemId, turnId, role, text, completed: true, truncated: false });
    } else if (event.kind === "toolStarted" || event.kind === "toolCompleted") {
      snapshotNotices.push(event);
    }
  }
  return { sequence: String(events.length), snapshotText: snapshotText.slice(-32), snapshotNotices: snapshotNotices.slice(-64),
    snapshotOmitted: snapshotText.length > 32 || snapshotNotices.length > 64 };
}

async function deliver(view: Mounted, events: WireNotice[]) {
  await act(async () => {
    for (const payload of events) view.callbacks[0]!({ payload });
  });
}

function check(view: Mounted, tabId: string, expected: WireTranscriptEntry[], phase: string) {
  const entry = useTrialConversationStore.getState().entries[tabId]!;
  const rows = entry.live?.items ?? entry.savedRows ?? [];
  const wanted = expected.flatMap(row => {
    if (row.kind === "turnEnd" || row.kind === "omitted") return [];
    return [{ id: JSON.stringify([row.turnId ?? null, row.itemId]),
      role: row.kind === "agent" ? "assistant" : row.kind === "user" ? "user" : "detail",
      value: row.kind === "tool" ? row.line : row.text }];
  });
  // Compare all positions as well as multiplicity, including equal prompts and tool results arriving out of order.
  const displayed = rows.filter(row => row.role === "user" || row.role === "assistant" || row.tool !== undefined);
  expect(displayed.map(row => ({ id: row.id, role: row.role, value: row.tool ? row.details[0] : row.text })), phase).toEqual(wanted);
  expect(displayed.filter(row => row.tool).map(row => row.tool!.status), phase)
    .toEqual(expected.flatMap(row => row.kind === "tool" ? [row.status] : []));
  const articles = Array.from(view.element.querySelectorAll<HTMLElement>("article[data-trial-item]"));
  const visible = articles.map(article => ({
    id: article.dataset.trialItem, role: article.dataset.trialRole,
    value: article.querySelector(article.dataset.trialRole === "detail" ? "details pre" : "[data-trial-markdown]")
      ?.textContent?.trim().split("\n")[0],
  }));
  // Work rows are grouped into disclosures. Both the messages and the tool list retain their recorded order.
  expect(visible.filter(row => row.role === "user" || row.role === "assistant"), phase)
    .toEqual(wanted.filter(row => row.role !== "detail"));
  expect(visible.filter(row => row.role === "detail" && row.value), phase)
    .toEqual(wanted.filter(row => row.role === "detail"));
  expect(view.calls().some(([name]) => name === "agent_wire_history"), phase).toBe(false);
}

it.each(runs)("%s keeps each Claude row once across disconnect, resume, next turn and another window", async name => {
  const { initial, resumed } = captures[name];
  const tab = projectionOf("claude", "history-" + name);
  const id = tab.tabId;
  const first = { ...ref(id), threadId: thread(initial) };
  const saved = transcript(initial.history);
  const updated = transcript(resumed.history);
  expect(thread(resumed)).toBe(first.threadId);
  expect(updated.slice(0, saved.length)).toEqual(saved);
  expect(updated).toHaveLength(saved.length + 2);
  expect(saved.filter(row => row.kind === "user")).toHaveLength(name === "forty" ? 40 : 1);
  expect(saved.filter(row => row.kind === "agent")).toHaveLength(name === "forty" ? 40 : 1);
  if (name === "tools30") expect(saved.filter(row => row.kind === "tool")).toHaveLength(30);

  let status: unknown = acpStatus(id, { conversation: first, sequence: "0" });
  const view = await mountConversation(tab, () => status, { boot });
  const live = notifications(first, initial.stream);
  await deliver(view, live);
  check(view, id, saved, "live");
  const results = new Map(initial.history.flatMap(row => row.type === "user" ? blocks(row) : [])
    .flatMap(block => block.type === "tool_result" ? [[block.tool_use_id, block.content] as const] : []));
  const outputs = initial.history.flatMap(row => row.type === "assistant" ? blocks(row) : [])
    .flatMap(block => block.type === "tool_use" ? [results.get(block.id)] : []);
  expect(useTrialConversationStore.getState().entries[id]!.live!.items.filter(row => row.tool).map(row => row.text))
    .toEqual(outputs);
  // Read while listening. The saved rows and the tail from the journal now describe the same items.
  status = acpStatus(id, { conversation: first, transcript: saved, ...snapshot(live) });
  await act(async () => { await refreshTrialWindow(); });
  check(view, id, saved, "overlap before disconnect");

  status = { tabId: id, activity: "stopped", reason: "trial_connection_lost", draft: "", transcript: saved, hasHistory: true };
  await view.send({ ...notice(id, live.length + 1, { kind: "error", message: "trial_connection_unconfirmed",
    code: null, willRetry: false }), ...first });
  expect(useTrialConversationStore.getState().entries[id]?.stopped).toBe(true);
  check(view, id, saved, "after disconnect");

  const next = { ...first, generation: "continued", subscriptionId: first.subscriptionId + "-continued" };
  status = { ...acpStatus(id, { conversation: next, sequence: "0", transcript: saved }), resumed: true };
  await act(async () => { await refreshTrialWindow(); });
  expect(useTrialConversationStore.getState().entries[id]?.ownsLive).toBe(true);
  check(view, id, saved, "just resumed");

  const more = notifications(next, resumed.stream);
  await deliver(view, more);
  check(view, id, updated, "after the next prompt");
  status = { ...acpStatus(id, { conversation: next, transcript: updated, ...snapshot(more) }), resumed: true };
  await act(async () => { await refreshTrialWindow(); });
  check(view, id, updated, "after the next prompt is saved");

  await cleanup();
  const other = { ...next, subscriptionId: ref(id).subscriptionId };
  const reopened = await mountConversation(tab, () => acpStatus(id, {
    conversation: other, transcript: updated, ...snapshot(notifications(other, resumed.stream)),
  }), { boot, placement: "dashboard" });
  check(reopened, id, updated, "in a fresh window");
});

it.each(["extra", "plan", "compact"] as const)("%s reopens the recorded chronology with a concurrent snapshot", async name => {
  const { initial } = captures[name];
  const tab = projectionOf("claude", "history-" + name);
  const owner = { ...ref(tab.tabId), threadId: thread(initial) };
  const saved = transcript(initial.history, name === "extra");
  const events = notifications(owner, initial.stream);
  const view = await mountConversation(tab, () => acpStatus(tab.tabId, {
    conversation: owner, transcript: saved, ...snapshot(events),
  }), { boot });
  check(view, tab.tabId, saved, name);
  const sent = saved.flatMap(row => row.kind === "user" ? [row.text] : []);
  if (name === "extra") {
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe(sent[1]);
    expect(events.filter(event => event.kind === "messageCompleted" && !event.turnId)).toHaveLength(1);
  } else if (name === "plan") {
    const ask = initial.stream.find(({ frame }) => frame.request?.tool_name === "ExitPlanMode")!.frame.request!;
    expect(initial.history.flatMap(blocks)).toContainEqual(expect.objectContaining({
      type: "tool_result", tool_use_id: ask.tool_use_id, is_error: true,
    }));
    expect(saved.filter(row => row.kind === "tool" && row.status === "failed")).toHaveLength(1);
  } else {
    // The native reader rejects broken lines and automatic content before the screen receives WireTranscriptEntry[].
    const summary = initial.history.find(row => row.isCompactSummary)!;
    expect(summary.message!.content).toContain("H11_SUMMARY");
    expect(sent).toHaveLength(3);
    expect(view.element.textContent).not.toMatch(/H11_SUMMARY|H11_HIDDEN|system-reminder/);
  }
});

// Compare the measured identifiers before projection. A fixture that copies message.id to every
// tool key or pairs results by arrival order cannot stand in for these captures.
it("preserves distinct native uuids and tool calls within one shared assistant message", () => {
  const { stream, history } = captures.tools30.initial;
  const ids = (frames: Frame[]) => frames.filter(row => row.type === "assistant" || row.type === "user")
    .map(row => [row.uuid, row.message!.id, ...blocks(row).flatMap(block =>
      block.type === "tool_use" ? [block.id] : block.type === "tool_result" ? [block.tool_use_id] : [])]);
  expect(ids(stream.map(row => row.frame))).toEqual(ids(history));
  const calls = history.filter(row => row.type === "assistant" && blocks(row).some(block => block.type === "tool_use"));
  expect(new Set(calls.map(row => row.message!.id)).size).toBe(1);
  const started = calls.flatMap(blocks).flatMap(block => block.type === "tool_use" ? [block.id] : []);
  expect(new Set(started).size).toBe(30);
  const finished = stream.flatMap(({ frame }) => blocks(frame)).flatMap(block => block.type === "tool_result" ? [block.tool_use_id] : []);
  expect(finished[0]).toBe(started[28]);
  expect(new Set(finished)).toEqual(new Set(started));
});

it("keeps a single tail when a 4 MiB transcript lost its oldest rows during this subscription", async () => {
  const { initial, resumed } = captures.forty;
  const tab = projectionOf("claude", "history-shrunk");
  const owner = { ...ref(tab.tabId), threadId: thread(initial) };
  const rows: WireTranscriptEntry[] = [{ kind: "omitted" }, ...transcript(resumed.history).slice(-16)];
  const events = notifications(owner, resumed.stream);
  // An older status can include the same final turn as the current journal.
  const view = await mountConversation(tab, () => acpStatus(tab.tabId, {
    conversation: owner, transcript: rows, ...snapshot(events), snapshotOmitted: true,
  }), { boot });
  check(view, tab.tabId, rows, "shrunk with a live tail");
  expect(view.element.textContent).toContain("これより前は省きました");
});
