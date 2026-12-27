/**
 * Whether the user has written to a conversation or a tab. The record lives in the
 * backend (`src-tauri/src/human_sent.rs`); this side keeps a copy so the screen can
 * ask without waiting. Only ids and times are held, never the text.
 *
 * Call `noteHumanSent` only where a person sends something, never from a shared
 * send function: what the AI sends goes through those too.
 */

import { listen } from "@tauri-apps/api/event";
import { forgetHumanSentIds, getHumanSentRecord, noteHumanSentIds } from "./ipc";

/** Typing reports every key, so a time this close to the known one is not sent again. */
const STEP_MS = 60_000;

const sent = new Map<string, number>();
const listeners = new Set<() => void>();
/** When the record was started; null until the backend has answered. */
let since: number | null = null;
let loading: Promise<void> | null = null;

function announce(): void {
  for (const listener of [...listeners]) listener();
}

/** Returns whether an id appeared or went away; a newer time alone is no change. */
function merge(entries: Record<string, number>, removed: readonly string[] = []): boolean {
  let changed = false;
  for (const id of removed) changed = sent.delete(id) || changed;
  for (const [id, at] of Object.entries(entries)) {
    const known = sent.get(id);
    changed ||= known === undefined;
    sent.set(id, Math.max(at, known ?? 0));
  }
  return changed;
}

/** Reads the record once and follows it. Every function here starts this by itself. */
export function loadHumanSent(): Promise<void> {
  loading ??= (async () => {
    await listen<{ sent: Record<string, number>; removed: string[] }>("human-sent-changed", ({ payload }) => {
      if (merge(payload.sent, payload.removed)) announce();
    });
    const record = await getHumanSentRecord();
    merge(record.sent);
    since = record.since;
    announce();
  })().catch((error: unknown) => {
    loading = null;
    console.warn("[mycmux] could not read who was written to:", error);
  });
  return loading;
}

export function hasHumanSent(agentSessionId: string | null | undefined): boolean {
  void loadHumanSent();
  return !!agentSessionId && sent.has(agentSessionId);
}

export function onHumanSentChanged(callback: () => void): () => void {
  void loadHumanSent();
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

export type HumanSentAnswer = "sent" | "not_sent" | "unknown";

/**
 * For tidying a finished child away, which only "not_sent" allows. `ids` are the
 * child's tab and conversation; `createdAt` is when it was started. A child older
 * than the record, or with no start time, is "unknown".
 */
export function humanSentAnswer(
  ids: readonly (string | null | undefined)[],
  createdAt: number | null | undefined,
): HumanSentAnswer {
  void loadHumanSent();
  if (ids.some(hasHumanSent)) return "sent";
  if (since === null || createdAt == null || createdAt < since) return "unknown";
  return "not_sent";
}

/**
 * The user sent something to this tab. Call it before the send, so that a failed
 * send still counts.
 */
export function noteHumanSent(tabSessionId: string, agentSessionId?: string | null): void {
  void loadHumanSent();
  const now = Date.now();
  const ids = [tabSessionId, agentSessionId].filter((id): id is string => !!id);
  const due = ids.filter((id) => now - (sent.get(id) ?? -Infinity) >= STEP_MS);
  if (due.length === 0) return;
  if (merge(Object.fromEntries(due.map((id) => [id, now])))) announce();
  void (async () => noteHumanSentIds(ids))().catch((error: unknown) => {
    console.warn("[mycmux] could not record a send:", error);
  });
}

/** For tabs and conversations that can no longer come back. */
export function forgetHumanSent(ids: string[]): void {
  if (merge({}, ids)) announce();
  void (async () => forgetHumanSentIds(ids))().catch((error: unknown) => {
    console.warn("[mycmux] could not drop send records:", error);
  });
}
