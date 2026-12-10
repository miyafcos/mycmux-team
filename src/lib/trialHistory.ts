import { fileEditDetails, trialToolTitle, type TrialItem } from "./agentWireConversation";
import type { WireHistoryBoundary } from "./agentWireTypes";

export interface TrialHistoryPage {
  start: string;
  text: string;
}

interface ArchivedItem extends TrialItem {
  nativeId?: string;
  turnId?: string;
  archiveEnd: string;
}

const utf8 = new TextEncoder();

function* historyLines(pages: readonly TrialHistoryPage[]) {
  let fragment = "";
  let expected: bigint | undefined;
  let offset = 0n;
  for (const page of pages) {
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
      yield { offset: offset.toString(), end: end.toString(), text };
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

export function projectTrialHistory(pages: readonly TrialHistoryPage[]): ArchivedItem[] {
  const items: ArchivedItem[] = [];
  const calls = new Map<string, ArchivedItem>();
  let activeTurn: string | undefined;
  for (const { offset, end, text } of historyLines(pages)) {
    let row: Record<string, unknown> | undefined;
    try {
      row = object(JSON.parse(text));
    } catch {
      continue;
    }
    const payload = object(row?.payload);
    if (!payload) continue;
    if (row?.type === "turn_context" || (row?.type === "event_msg" && payload.type === "task_started")) {
      activeTurn = string(payload.turn_id);
      continue;
    }
    const turnId = string(payload.turn_id) ?? activeTurn;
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
        if (content) items.push({ ...archived, role: payload.role, text: content });
      } else if (payload.type === "function_call" || payload.type === "custom_tool_call") {
        const name = string(payload.name) ?? "";
        const title = trialToolTitle(name);
        archived.title = title ?? "ツール";
        archived.details = [
          ...(!title && name ? [name] : []),
          ...[string(payload.arguments ?? payload.input)].filter((arg): arg is string => !!arg),
        ];
        archived.nativeId ??= callId;
        archived.complete = false;
        if (callId) calls.set(callId, archived);
        items.push(archived);
      } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
        const output = body(payload.output ?? payload.content);
        const called = callId ? calls.get(callId) : undefined;
        if (called) {
          called.text = output;
          called.complete = true;
        } else if (output) items.push({ ...archived, title: "ツールの結果", text: output });
      }
    } else if (row?.type === "event_msg" && payload.type === "patch_apply_end") {
      const changes = object(payload.changes);
      if (!changes) continue;
      const details = Object.entries(changes).flatMap(([path, value]) => {
        const change = object(value);
        if (!change) return [];
        const kind = { type: change.type, movePath: string(change.move_path ?? change.movePath) };
        return fileEditDetails({ path, kind, diff: body(change.unified_diff ?? change.diff ?? change.content) });
      });
      if (details.length) items.push({ ...archived, nativeId: nativeId ?? callId,
        title: "ファイルの変更", complete: payload.success === true, details });
    }
  }
  return items;
}

export function combineTrialHistory(
  saved: readonly ArchivedItem[], live: readonly TrialItem[], boundary: WireHistoryBoundary | undefined,
  subscriptionId: string | undefined, omitted: boolean,
): TrialItem[] {
  if (!boundary || boundary.subscriptionId !== subscriptionId) return [...saved, ...live];
  const observed = live.flatMap(item => {
    if (!item.complete || BigInt(item.sequence) > BigInt(boundary.liveAfter)) return [];
    // Live IDs are the turn/item pair assigned by the current subscription.
    if (!item.id.startsWith("[")) return [];
    const [turn, itemId] = JSON.parse(item.id) as [string | null, string];
    return [{ item, turn, itemId }];
  });
  const covered = new Set<string>();
  for (const row of saved) {
    const seal = boundary.archiveMatches?.find(match => match.start === row.position && match.end === row.archiveEnd);
    if (!row.nativeId && seal && BigInt(seal.sequence) <= BigInt(boundary.liveAfter)) {
      const counterpart = live.find(item => item.complete && !item.truncated
        && item.sequence === seal.sequence && item.role === row.role && item.text === row.text);
      if (counterpart) covered.add(counterpart.id);
    } else if (row.nativeId) {
      const matches = observed.filter(({ item, turn, itemId }) => itemId === row.nativeId
        && item.role === row.role && (!row.turnId || turn === row.turnId));
      if (matches.length === 1) covered.add(matches[0]!.item.id);
    } else if (!omitted && row.turnId && row.role !== "detail") {
      // Some rollout messages carry only the enclosing turn. Match an
      // occurrence within that turn when the complete matching set is visible.
      const matching = observed.filter(({ item, turn }) => turn === row.turnId
        && item.role === row.role && item.text === row.text);
      const archived = saved.filter(item => item.turnId === row.turnId && item.role === row.role && item.text === row.text);
      if (matching.length === archived.length) matching.forEach(({ item }) => covered.add(item.id));
    }
  }
  return [...saved, ...live.filter(item => !covered.has(item.id))];
}
