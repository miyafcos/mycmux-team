import { fileEditDetails, trialToolTitle, type TrialItem } from "./agentWireConversation";
import type { WireHistoryBoundary, WireHistoryRecord } from "./agentWireTypes";
import { trialItemTurn, trialToolDeclined, trialToolFailed } from "./trialWorkLog";

export interface TrialHistoryPage {
  start: string;
  next?: string;
  records?: readonly WireHistoryRecord[];
  text?: string;
}

export interface ArchivedItem extends TrialItem {
  nativeId?: string;
  turnId?: string;
  archiveEnd: string;
  /** A patch with a call id on a page that names no turn at all. */
  unboundPatch?: true;
}

const utf8 = new TextEncoder();

function* historyLines(pages: readonly TrialHistoryPage[]) {
  let fragment = "";
  let expected: bigint | undefined;
  let offset = 0n;
  for (const page of pages) {
    // Filtered pages keep the offsets of the original JSONL. Never derive them from
    // the shortened values that crossed IPC. A raw fragment cannot span a filtered page.
    if (page.records) {
      fragment = "";
      expected = undefined;
      for (const { start, end, row } of page.records) yield { offset: start, end, row };
      continue;
    }
    if (page.text === undefined) continue;
    const start = BigInt(page.start);
    if (start !== expected) {
      fragment = "";
      offset = start;
    }
    expected = start + BigInt(utf8.encode(page.text).length);
    const records = (fragment + page.text).split("\n");
    fragment = records.pop() ?? "";
    for (const text of records) {
      const end = offset + BigInt(utf8.encode(text + "\n").length);
      try {
        yield { offset: offset.toString(), end: end.toString(), row: JSON.parse(text) as unknown };
      } catch {
        // A legacy page may start midway through a record.
      }
      offset = end;
    }
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function body(value: unknown): string {
  if (typeof value === "string") return value;
  return Array.isArray(value) ? value.flatMap(part => string(object(part)?.text) ?? []).join("\n") : "";
}

function sameArchived(a: ArchivedItem, b: ArchivedItem): boolean {
  const facts = (item: ArchivedItem) => item.tool ? JSON.stringify(item.tool) : "";
  return a.archiveEnd === b.archiveEnd && a.id === b.id && a.position === b.position && a.sequence === b.sequence
    && a.role === b.role && a.title === b.title && a.text === b.text && a.complete === b.complete && a.truncated === b.truncated
    && a.nativeId === b.nativeId && a.turnId === b.turnId && a.unboundPatch === b.unboundPatch && facts(a) === facts(b)
    && a.details.length === b.details.length && a.details.every((detail, index) => detail === b.details[index]);
}

/**
 * The rows of the saved pages. A row that is the same as in `previous` (its position and its content) is that
 * object again, so a page added to the end draws only what is new or changed (F1A-07).
 */
export function projectTrialHistory(pages: readonly TrialHistoryPage[], previous: readonly ArchivedItem[] = []): ArchivedItem[] {
  return projectTrialHistoryWithEnds(pages, previous).items;
}

/**
 * The same rows, and how each turn the history tells the end of ended: "completed" for a finished one,
 * "interrupted" for one that was stopped. A turn with no end line is not in the table, so it is not taken for
 * a finished one (C3f1 stage review, round 2, F1A2-10).
 */
export function projectTrialHistoryWithEnds(
  pages: readonly TrialHistoryPage[], previous: readonly ArchivedItem[] = [],
) {
  const { items, turnEnds, turnTimes } = projectPages(pages);
  if (!previous.length) return { items, turnEnds, turnTimes };
  const before = new Map(previous.map(item => [item.id, item]));
  return { turnEnds, turnTimes, items: items.map(item => {
    const old = before.get(item.id);
    return old && sameArchived(old, item) ? old : item;
  }) };
}

function eventTime(value: unknown, timestamp: unknown): number | undefined {
  const ms = typeof value === "number" ? value : typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
}

function projectPages(pages: readonly TrialHistoryPage[]) {
  const starts = new Map<string, number>();
  const turnTimes: Record<string, { start: number; end: number; pausedMs: number }> = Object.create(null);
  const items: ArchivedItem[] = [];
  const turnEnds: Record<string, string> = {};
  const calls = new Map<string, ArchivedItem>();
  const patches: ArchivedItem[] = [];
  let activeTurn: string | undefined;
  let pendingUser: ArchivedItem | undefined;
  let leading = true;
  for (const { offset, end, row: raw } of historyLines(pages)) {
    const preceding = pendingUser;
    pendingUser = undefined;
    const row = object(raw);
    const payload = object(row?.payload);
    if (!payload) continue;
    if (row?.type === "turn_context" || (row?.type === "event_msg" && payload.type === "task_started")) {
      leading = false;
      activeTurn = string(payload.turn_id);
      if (activeTurn && payload.type === "task_started") {
        const at = eventTime(payload.started_at_ms, row.timestamp);
        if (at !== undefined) starts.set(activeTurn, at);
      }
      continue;
    }
    if (row?.type === "event_msg" && (payload.type === "task_complete" || payload.type === "turn_aborted")) {
      const ended = string(payload.turn_id) ?? activeTurn;
      // Older pages can start inside a turn, with only the end naming it.
      if (leading && ended && items.every(item => !item.turnId || item.turnId === ended)) {
        for (const item of items) item.turnId ??= ended;
      }
      leading = false;
      if (ended) {
        turnEnds[ended] = payload.type === "task_complete" ? "completed" : "interrupted";
        const duration = payload.duration_ms;
        const start = starts.get(ended);
        const finish = eventTime(payload.completed_at_ms, row.timestamp);
        if (typeof duration === "number" && Number.isSafeInteger(duration) && duration >= 0) {
          turnTimes[ended] = { start: 0, end: duration, pausedMs: 0 };
        } else if (start !== undefined && finish !== undefined && finish >= start) {
          turnTimes[ended] = { start, end: finish, pausedMs: 0 };
        }
        starts.delete(ended);
      }
      // A row that comes after the end and names no turn belongs to no turn.
      if (!string(payload.turn_id) || ended === activeTurn) activeTurn = undefined;
      continue;
    }
    const turnId = string(payload.turn_id) ?? string(object(payload.internal_chat_message_metadata_passthrough)?.turn_id) ?? activeTurn;
    if (row?.type === "event_msg" && payload.type === "item_completed") {
      const item = object(payload.item);
      const id = string(item?.id);
      if (preceding && turnId && (!preceding.turnId || preceding.turnId === turnId) && item?.type === "UserMessage" && id) {
        preceding.turnId = turnId;
        preceding.nativeId = id;
      }
      continue;
    }
    const nativeId = string(payload.item_id) ?? string(payload.id);
    const callId = string(payload.call_id);
    const archived: ArchivedItem = {
      archiveEnd: end,
      id: "history-" + offset, position: offset, sequence: "0", title: "", role: "detail",
      text: "", details: [], complete: true, truncated: false, nativeId, turnId,
    };
    if (row?.type === "response_item") {
      if (payload.type === "message" && (payload.role === "user" || payload.role === "assistant")) {
        const content = body(payload.content);
        if (content) {
          const message: ArchivedItem = { ...archived, role: payload.role, text: content };
          items.push(message);
          if (message.role === "user") pendingUser = message;
        }
      } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
        const name = string(payload.name) ?? "";
        const title = trialToolTitle(name);
        archived.title = title ?? "ツール";
        archived.details = [
          ...(!title && name ? [name] : []),
          ...[string(payload.arguments ?? payload.input)].filter((arg): arg is string => !!arg),
        ];
        // A single action can name the command row. Keep the full invocation and arguments in its detail.
        const actions = payload.commandActions;
        const label = Array.isArray(actions) && actions.length === 1 ? string(object(actions[0])?.command) : undefined;
        if (label?.trim() && ["exec_command", "shell_command", "shell", "commandExecution"].includes(name)) {
          const original = string(payload.command);
          if (original && !archived.details.includes(original)) archived.details.push(original);
          archived.tool = { kind: "command", command: label, exitCode: null, status: string(payload.status) ?? null, paths: [] };
        }
        archived.nativeId = callId ?? nativeId;
        archived.complete = false;
        if (callId) calls.set(callId, archived);
        items.push(archived);
      } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
        const output = body(payload.output ?? payload.content);
        const called = callId ? calls.get(callId) : undefined;
        if (called) {
          called.text = output;
          called.complete = true;
        } else if (output) items.push({ ...archived, nativeId: callId ?? nativeId, title: "ツールの結果", text: output });
      }
    } else if (row?.type === "event_msg" && payload.type === "patch_apply_end") {
      const changes = object(payload.changes) ?? {};
      const details = Object.entries(changes).flatMap(([path, value]) => {
        const change = object(value);
        if (!change) return [];
        const kind = { type: change.type, movePath: string(change.move_path ?? change.movePath) };
        return fileEditDetails({ path, kind, diff: body(change.unified_diff ?? change.diff ?? change.content) });
      });
      // A patch that did not apply is finished and failed: it is not a tool still running (F1A-13).
      const failed = payload.success === false;
      if (details.length || failed) {
        const patch: ArchivedItem = { ...archived, nativeId: callId ?? nativeId,
          title: "ファイルの変更", complete: payload.success === true || failed, details,
          ...(failed ? { tool: { kind: "file" as const, command: null, exitCode: null, status: "failed", paths: Object.keys(changes) } } : {}) };
        items.push(patch);
        if (callId && !turnId && details.length) patches.push(patch);
      }
    }
  }
  // A page can start inside a turn while its end has not yet been written.
  if (leading) {
    const turn = items.find(item => item.turnId)?.turnId;
    if (turn && items.every(item => !item.turnId || item.turnId === turn)) {
      for (const item of items) if (item.role === "detail" && item.nativeId) item.turnId ??= turn;
    } else if (!turn) {
      for (const patch of patches) patch.unboundPatch = true;
    }
  }
  return { items, turnEnds, turnTimes };
}

/**
 * A saved row keeps its place, but takes what the live row that is the same one knows better: that the tool
 * failed or finished (the saved page may hold its call and not its result), and the words of a message as they were
 * corrected. A row that differs in none is the saved object itself (C3f1 stage review, round 2, F1A2-12; round 3,
 * F1A3-16). A live message that is cut short does not replace the whole saved message it is the start of (F1A3-17);
 * when its words are taken, its mark that they are cut comes with them.
 */
function adopt(row: ArchivedItem, live: TrialItem): ArchivedItem {
  const failed = trialToolDeclined(live) ? !trialToolDeclined(row)
    : trialToolFailed(live) && !trialToolFailed(row);
  const settled = live.role === "detail" && live.complete && !row.complete;
  const cutStart = live.truncated && row.text.length > live.text.length && row.text.startsWith(live.text);
  const words = live.role !== "detail" && live.role === row.role && live.text !== row.text && !cutStart;
  // Rollouts can contain only the generic function call, even after its output has arrived.
  const original = live.tool?.originalCommand;
  const turnId = row.unboundPatch ? trialItemTurn(live) : undefined;
  if (!failed && !settled && !words && !original && !turnId) return row;
  return { ...row, ...(turnId ? { turnId } : {}), ...(failed || settled ? { complete: true, ...(live.tool ? { tool: live.tool } : {}) } : {}),
    ...(original ? { tool: live.tool, details: row.details.includes(original) ? row.details : [...row.details, original] } : {}),
    ...(words ? { text: live.text, truncated: live.truncated } : {}) };
}

// What was taken for a pair of a saved row and a live row, so the same pair gives the same object when something else
// changes (F1A3-25): the rows and the lines that draw them are not made again for a letter in another turn.
const adopted = new WeakMap<ArchivedItem, WeakMap<TrialItem, ArchivedItem>>();

function takeLive(row: ArchivedItem, live: TrialItem): ArchivedItem {
  const known = adopted.get(row)?.get(live);
  if (known) return known;
  const taken = adopt(row, live);
  let byLive = adopted.get(row);
  if (!byLive) adopted.set(row, byLive = new WeakMap());
  byLive.set(live, taken);
  return taken;
}

/**
 * The saved pages define the order. Keep the live rows until this projection:
 * removing a match in the store would lose the position of a neighbouring
 * live-only action, such as a web search.
 */
export function combineTrialHistory(
  saved: readonly ArchivedItem[], live: readonly TrialItem[], boundary: WireHistoryBoundary | undefined,
  subscriptionId: string | undefined, omitted: boolean,
): TrialItem[] {
  if (!saved.length || !live.length) return [...saved, ...live];
  const same = boundary && boundary.subscriptionId === subscriptionId;
  const exact = new Map<string, ArchivedItem>();
  const bySequence = new Map<string, TrialItem>();
  const seals = new Map<string, string>();
  if (same && boundary.archiveMatches?.length) {
    for (const seal of boundary.archiveMatches) {
      if (BigInt(seal.sequence) <= BigInt(boundary.liveAfter)) seals.set(seal.start + ":" + seal.end, seal.sequence);
    }
    for (const item of live) if (item.position !== "0") bySequence.set(item.sequence, item);
  }

  const matched = new Map<TrialItem, ArchivedItem>();
  const paired = new Map<ArchivedItem, TrialItem>();
  const pair = (row: ArchivedItem, item: TrialItem) => {
    if (item.role !== row.role || matched.has(item) || paired.has(row)) return;
    matched.set(item, row);
    paired.set(row, item);
  };
  for (const row of saved) {
    if (row.nativeId && row.turnId) {
      exact.set(JSON.stringify([row.turnId, row.nativeId]), row);
    } else if (!row.nativeId && seals.size) {
      const sequence = seals.get(row.position + ":" + row.archiveEnd);
      const item = sequence && bySequence.get(sequence);
      if (item && item.complete && !item.truncated && item.text === row.text) pair(row, item);
    }
  }
  // Native turn/item pairs survive a subscription change and a write between
  // the initial sequence observation and the file's actual fixed end.
  for (const item of live) {
    const row = exact.get(item.id);
    if (row) pair(row, item);
  }

  // With no turn evidence on this page, require a unique call on both sides
  // and the same file operations and diffs. Never use a bare item id for speech.
  if (saved.some(row => row.unboundPatch)) {
    const patches = new Map<string, ArchivedItem | null>();
    const files = new Map<string, TrialItem | null>();
    for (const row of saved) {
      if (row.nativeId && row.role === "detail") {
        patches.set(row.nativeId, row.unboundPatch && !patches.has(row.nativeId) ? row : null);
      }
    }
    for (const item of live) {
      if (item.role !== "detail" || !item.id.startsWith("[")) continue;
      let key: unknown;
      try { key = JSON.parse(item.id); } catch { continue; }
      if (!Array.isArray(key) || key.length !== 2) continue;
      const [turn, id] = key as unknown[];
      if (typeof id !== "string" || !patches.get(id)) continue;
      files.set(id, typeof turn === "string" && turn && item.tool?.kind === "file" && !files.has(id) ? item : null);
    }
    for (const [id, row] of patches) {
      const item = files.get(id);
      if (row && item && row.details.length === item.details.length
        && row.details.every((part, i) => part === item.details[i])) pair(row, item);
    }
  }

  // Older recordings may lack item_completed. A msg_ id on a user response
  // identifies the stored response, not the notification. Pair occurrences,
  // never every equal string, and never across turns.
  const fallback = new Map<string, { rows: ArchivedItem[]; next: number }>();
  for (const row of saved) {
    if (paired.has(row) || !row.turnId || row.role === "detail") continue;
    if (row.nativeId && !(row.role === "user" && row.nativeId.startsWith("msg_"))) continue;
    const key = JSON.stringify([row.turnId, row.role, row.text]);
    const group = fallback.get(key);
    if (group) group.rows.push(row);
    else fallback.set(key, { rows: [row], next: 0 });
  }
  if (fallback.size) {
    for (const item of live) {
      if (matched.has(item) || item.role === "detail" || !item.id.startsWith("[") || !item.complete || item.truncated) continue;
      const [turn] = JSON.parse(item.id) as [string | null];
      if (!turn) continue;
      const group = fallback.get(JSON.stringify([turn, item.role, item.text]));
      const row = group?.rows[group.next];
      if (!group || !row || (omitted && !row.nativeId)) continue;
      group.next++;
      pair(row, item);
    }
  }

  if (!paired.size) return [...saved, ...live];
  const following = new Map<ArchivedItem, TrialItem[]>();
  // Only a match at the very first saved row proves the live prefix
  // precedes the entire page. Otherwise it could repeat an unmatched row.
  const result: TrialItem[] = [];
  const keepPrefix = paired.has(saved[0]!);
  let previous: ArchivedItem | undefined;
  for (const item of live) {
    const row = matched.get(item);
    if (row) previous = row;
    else if (previous) {
      const group = following.get(previous);
      if (group) group.push(item);
      else following.set(previous, [item]);
    } else if (keepPrefix) result.push(item);
  }
  for (const row of saved) {
    const item = paired.get(row);
    result.push(item && (item.complete || row.unboundPatch) ? takeLive(row, item) : row);
    for (const extra of following.get(row) ?? []) result.push(extra);
  }
  return result;
}
