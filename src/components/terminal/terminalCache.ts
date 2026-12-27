import type { FitAddon } from "@xterm/addon-fit";
import type { SearchAddon } from "@xterm/addon-search";
import type { IMarker, Terminal } from "@xterm/xterm";
import { currentPtyRead, ptyReadGeneration, retainPtyReads, type PtyReadGeneration } from "../../lib/ptyReadGeneration";
import { writeToSession, type FrontendDataBatch } from "../../lib/ipc";
import { useToastStore } from "../../stores/toastStore";
import {
  TERMINAL_BATCH_RETAINED_MAX_BYTES,
  trimOldestBatchesToByteCap,
} from "../../lib/terminalBatchQueue";

export interface PendingFrontendBatch {
  batch: FrontendDataBatch;
  acked: boolean;
}

export interface CachedTerm {
  term: Terminal;
  fitAddon: FitAddon;
  searchAddon: SearchAddon;
  xtermElement: HTMLElement;
  unlistenExit: (() => void) | null;
  scrollbackEnd?: number;
  parsedClickEnd?: number;
  disposeRenderer?: () => void;
}

export const termCache = new Map<string, CachedTerm>();
export const liveTerms = new Map<string, Terminal>();
// Read authority belongs to this exact parsed Terminal, never just a session ID.
// A retained hidden mount can attach its PTY without parsing any output.
const readableTerminalBuffers = new WeakSet<Terminal>();
const parsedPtyGenerations = new WeakMap<Terminal, ReturnType<typeof ptyReadGeneration>>();
type ParseTicket = { generation: PtyReadGeneration; finish: (parsed: boolean) => boolean };
const submittedWrites = new WeakMap<Terminal, Set<ParseTicket>>();
const failedWrites = new WeakMap<Terminal, PtyReadGeneration>();

/** Actual parse callbacks, not ACK/watchdog settlement, release read authority. */
export function beginTerminalBufferWrite(sessionId: string, term: Terminal, generation: PtyReadGeneration): (parsed: boolean) => boolean {
  const release = retainPtyReads(sessionId);
  const pending = submittedWrites.get(term) ?? new Set<ParseTicket>();
  const ticket: ParseTicket = { generation, finish: parsed => {
    if (!pending.delete(ticket)) return false;
    if (!pending.size) submittedWrites.delete(term);
    if (!parsed && currentPtyRead(sessionId, generation)) {
      failedWrites.set(term, generation); parsedPtyGenerations.delete(term);
    }
    const accepted = parsed && currentPtyRead(sessionId, generation);
    release(); return accepted;
  } };
  pending.add(ticket); submittedWrites.set(term, pending);
  if (failedWrites.get(term) !== generation) failedWrites.delete(term);
  return ticket.finish;
}

export function terminalHeartbeatCounts() {
  const cached = new Set([...termCache.values()].map(entry => entry.term));
  const terms = new Set([...liveTerms.values(), ...cached]);
  let pendingTickets = 0;
  for (const term of terms) pendingTickets += submittedWrites.get(term)?.size ?? 0;
  return { liveCount: terms.size - cached.size, cacheCount: cached.size, pendingTickets };
}

export function cancelTerminalBufferWrites(term: Terminal): void {
  for (const ticket of [...submittedWrites.get(term) ?? []]) ticket.finish(false);
}

export function pendingTerminalBufferWrites(term: Terminal, generation: PtyReadGeneration): number {
  return [...submittedWrites.get(term) ?? []].filter(ticket => ticket.generation === generation).length;
}

export function markTerminalBufferReady(term: Terminal, generation?: PtyReadGeneration): void {
  readableTerminalBuffers.add(term);
  const sessionId = [...liveTerms].find(([, current]) => current === term)?.[0]
    ?? [...termCache].find(([, cached]) => cached.term === term)?.[0];
  if (generation || sessionId) parsedPtyGenerations.set(term, generation ?? ptyReadGeneration(sessionId!));
}

export function isTerminalBufferReady(term: Terminal): boolean {
  return readableTerminalBuffers.has(term);
}
const currentOutputParsers = new WeakMap<Terminal, () => boolean>();

/** The mounted pump supplies its actual visibility, parking and replay state. */
export function registerCurrentOutputParser(sessionId: string, term: Terminal, parsing: () => boolean): void {
  const generation = ptyReadGeneration(sessionId);
  currentOutputParsers.set(term, () => currentPtyRead(sessionId, generation) && parsing());
}

export function isTerminalParsingCurrentOutput(sessionId: string): boolean {
  const term = liveTerms.get(sessionId);
  const generation = ptyReadGeneration(sessionId);
  return Boolean(term && !termCache.has(sessionId) && isTerminalBufferReady(term)
    && parsedPtyGenerations.get(term) === generation && !pendingTerminalBufferWrites(term, generation)
    && failedWrites.get(term) !== generation && currentOutputParsers.get(term)?.());
}

export function hasParsedClickBuffer(term: Terminal, generation: PtyReadGeneration): boolean {
  return generation.epoch !== undefined && parsedPtyGenerations.get(term)?.epoch === generation.epoch
    && isTerminalBufferReady(term) && !submittedWrites.has(term) && !failedWrites.has(term);
}

export function isReattachedClickBufferCurrent(sessionId: string, term: Terminal, verified: PtyReadGeneration): boolean {
  return liveTerms.get(sessionId) === term && !termCache.has(sessionId) && currentPtyRead(sessionId, verified)
    && hasParsedClickBuffer(term, verified) && currentOutputParsers.get(term)?.() === true;
}

/** A ready current buffer with submitted writes, not permission to read it.
 * The pump itself also reports false while its write callback is outstanding. */
export function isTerminalBufferWritePending(sessionId: string): boolean {
  const term = liveTerms.get(sessionId);
  const generation = ptyReadGeneration(sessionId);
  return Boolean(term && !termCache.has(sessionId) && isTerminalBufferReady(term)
    && currentPtyRead(sessionId, generation) && parsedPtyGenerations.get(term) === generation
    && pendingTerminalBufferWrites(term, generation) && failedWrites.get(term) !== generation
    && currentOutputParsers.has(term));
}

/** Between the start of a redraw and its end (DECSET 2026), when rows of the screen can be missing. */
export function isTerminalDrawing(sessionId: string): boolean {
  return liveTerms.get(sessionId)?.modes?.synchronizedOutputMode === true;
}

export const terminalSizeCache = new Map<string, { cols: number; rows: number }>();
export const terminalWriteCounters = new Map<string, number>();
export const terminalDeferredBatches = new Map<string, PendingFrontendBatch[]>();
export const terminalRawTailBySession = new Map<string, TerminalRawTail>();
export const terminalScrollbackResyncNeeded = new Set<string>();
export const terminalInitialReplayMarkers = new Map<string, IMarker>();

export interface SessionTurnMark {
  marker: IMarker;
  label: string;
  at: number;
  /** Submit-time scrollback end. Stored for a future exact reanchor; unread. */
  scrollbackOffset?: number;
}

export const terminalTurnMarks = new Map<string, SessionTurnMark[]>();
export const MAX_TURN_MARKS_PER_SESSION = 200;
export const MAX_CACHED_TERMINALS = 12;

export function pruneTurnMarks(sessionId: string): SessionTurnMark[] {
  const marks = terminalTurnMarks.get(sessionId);
  if (!marks || marks.length === 0) return [];
  const kept = marks.filter((mark) => !mark.marker.isDisposed && mark.marker.line >= 0);
  if (kept.length === 0) {
    terminalTurnMarks.delete(sessionId);
    return [];
  }
  if (kept.length !== marks.length) {
    terminalTurnMarks.set(sessionId, kept);
  }
  return kept;
}
const terminalOutputDecoders = new Map<string, TextDecoder>();

const PASTE_CHUNK = 1024;
const INPUT_IPC_BATCH_CHARS = 4 * 1024;
const INPUT_BACKPRESSURE_RETRY_DELAYS_MS = [8, 16, 32, 64, 128, 256, 512] as const;
const INPUT_BACKPRESSURE_RETRY_PAUSE_MS = 512;
const TERMINAL_RAW_TAIL_MAX_BYTES = 32 * 1024;
const INPUT_FAILURE_TOAST_DEBOUNCE_MS = 3000;
// A reply must stay in order without sharing a revision with real input.
type TerminalInput = string | { terminalReply: string } | { promptAnswer: string };
interface TerminalInputQueue {
  pending: TerminalInput[];
  draining: boolean;
  cancelled: boolean;
}
const terminalInputQueues = new Map<string, TerminalInputQueue>();
const terminalInputFailureToastAt = new Map<string, number>();
const terminalEvictionCleanups = new Set<(sessionId: string) => void>();

// Sessions whose cache slot was evicted while their Terminal was still mounted
// (i.e. an *active* tab was closed, so cacheCurrentTerminal had not yet run and
// the cache lookup in evictTerminalCache missed). The eventual unmount must
// dispose the Terminal instead of re-caching it, otherwise the Terminal leaks
// in termCache forever with no remaining reference (FE-N1).
const sessionsEvictedWhileMounted = new Set<string>();

export function getTerminalOutputDecoder(sessionId: string): TextDecoder {
  const existing = terminalOutputDecoders.get(sessionId);
  if (existing) return existing;
  const decoder = new TextDecoder();
  terminalOutputDecoders.set(sessionId, decoder);
  return decoder;
}

export function resetTerminalOutputDecoder(sessionId: string): TextDecoder {
  const decoder = new TextDecoder();
  terminalOutputDecoders.set(sessionId, decoder);
  return decoder;
}

// True only for the window between an active-tab evict and its unmount. Used by
// the write-side helpers to avoid re-creating per-session bookkeeping entries
// (write counters / raw tails) that evictTerminalCache just deleted, in case an
// in-flight write pump resumes before the component unmounts.
function isSessionEvictedWhileMounted(sessionId: string): boolean {
  return sessionsEvictedWhileMounted.has(sessionId);
}

export function registerTerminalCacheEvictionCleanup(callback: (sessionId: string) => void): () => void {
  terminalEvictionCleanups.add(callback);
  return () => terminalEvictionCleanups.delete(callback);
}

export function enqueueSessionWrite(sessionId: string, data: TerminalInput): void {
  if (!data) return;
  const queue: TerminalInputQueue = terminalInputQueues.get(sessionId) ?? {
    pending: [],
    draining: false,
    cancelled: false,
  };
  queue.pending.push(data);
  terminalInputQueues.set(sessionId, queue);
  if (!queue.draining) {
    queue.draining = true;
    void drainTerminalInputQueue(sessionId, queue);
  }
}

function isInputBackpressure(error: unknown): boolean {
  return String(error).includes("PTY_INPUT_BACKPRESSURE");
}

function waitForInputRetry(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function writeTerminalInputWithRetry(sessionId: string, data: TerminalInput): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      if (typeof data === "string") await writeToSession(sessionId, data);
      else if ("promptAnswer" in data) await writeToSession(sessionId, data.promptAnswer, false, true);
      else await writeToSession(sessionId, data.terminalReply, true);
      return;
    } catch (error) {
      if (!isInputBackpressure(error) || attempt >= INPUT_BACKPRESSURE_RETRY_DELAYS_MS.length) {
        throw error;
      }
      await waitForInputRetry(INPUT_BACKPRESSURE_RETRY_DELAYS_MS[attempt]);
    }
  }
}

function takeTerminalInputBatch(queue: TerminalInputQueue): TerminalInput {
  let batch = "";
  while (queue.pending.length > 0 && batch.length < INPUT_IPC_BATCH_CHARS) {
    const next = queue.pending[0];
    if (typeof next !== "string") {
      if (batch) break;
      queue.pending.shift();
      return next;
    }
    const available = INPUT_IPC_BATCH_CHARS - batch.length;
    if (next.length <= available) {
      batch += next;
      queue.pending.shift();
      continue;
    }
    if (
      available === 1
      && batch.length > 0
      && next.length > 1
      && next.charCodeAt(0) >= 0xd800
      && next.charCodeAt(0) <= 0xdbff
      && next.charCodeAt(1) >= 0xdc00
      && next.charCodeAt(1) <= 0xdfff
    ) {
      break;
    }
    const end = computeSafeChunkEnd(next, 0, available);
    batch += next.slice(0, end);
    queue.pending[0] = next.slice(end);
  }
  return batch;
}

async function drainTerminalInputQueue(
  sessionId: string,
  queue: TerminalInputQueue,
): Promise<void> {
  try {
    while (!queue.cancelled && queue.pending.length > 0) {
      const batch = takeTerminalInputBatch(queue);
      try {
        await writeTerminalInputWithRetry(sessionId, batch);
      } catch (error) {
        const backedUp = isInputBackpressure(error);
        // The backend rejects backpressured writes before enqueueing them.
        // Put the exact batch back at the front so typed/pasted input remains
        // ordered and is never lost merely because ConPTY stayed busy longer
        // than one bounded retry window.
        if (backedUp && !queue.cancelled) {
          queue.pending.unshift(batch);
        }
        console.error(error);
        const now = Date.now();
        const lastToastAt = terminalInputFailureToastAt.get(sessionId) ?? 0;
        if (now - lastToastAt >= INPUT_FAILURE_TOAST_DEBOUNCE_MS) {
          terminalInputFailureToastAt.set(sessionId, now);
          const message = backedUp
            ? "Terminal input is backed up; retrying"
            : "Terminal input failed to send";
          useToastStore.getState().pushToast(message, "error");
        }
        if (backedUp && !queue.cancelled) {
          await waitForInputRetry(INPUT_BACKPRESSURE_RETRY_PAUSE_MS);
        }
      }
    }
  } finally {
    queue.draining = false;
    if (queue.pending.length === 0 && terminalInputQueues.get(sessionId) === queue) {
      terminalInputQueues.delete(sessionId);
    } else if (
      !queue.cancelled
      && queue.pending.length > 0
      && terminalInputQueues.get(sessionId) === queue
      && !queue.draining
    ) {
      queue.draining = true;
      void drainTerminalInputQueue(sessionId, queue);
    }
  }
}

// Given a proposed chunk-end offset (exclusive), pull it back by one UTF-16
// code unit if it would split a surrogate pair (high surrogate at end-1 with
// its low surrogate immediately after at end). This keeps astral-plane
// characters (emoji, some CJK extension characters) intact across chunks
// instead of letting Rust's String (which cannot hold an unpaired surrogate)
// corrupt them at the IPC boundary. `start` bounds how far back we can pull
// so a chunk never becomes empty (degenerate case: two low surrogates in a
// row would otherwise never find a safe boundary going backwards).
export function computeSafeChunkEnd(data: string, start: number, end: number): number {
  if (end >= data.length || end <= start) return end;
  const before = data.charCodeAt(end - 1);
  const after = data.charCodeAt(end);
  const isHighSurrogate = before >= 0xd800 && before <= 0xdbff;
  const isLowSurrogate = after >= 0xdc00 && after <= 0xdfff;
  if (isHighSurrogate && isLowSurrogate && end - 1 > start) {
    return end - 1;
  }
  return end;
}

export function chunkedWrite(sessionId: string, data: string, promptAnswer = false): void {
  if (!promptAnswer && data.length <= PASTE_CHUNK) {
    enqueueSessionWrite(sessionId, data);
    return;
  }
  let offset = 0;
  while (offset < data.length) {
    const end = computeSafeChunkEnd(data, offset, Math.min(offset + PASTE_CHUNK, data.length));
    const chunk = data.slice(offset, end);
    enqueueSessionWrite(sessionId, promptAnswer ? { promptAnswer: chunk } : chunk);
    offset = end;
  }
}

export function takeDeferredTerminalBatches(sessionId: string): PendingFrontendBatch[] {
  const batches = terminalDeferredBatches.get(sessionId);
  terminalDeferredBatches.delete(sessionId);
  return batches ?? [];
}

export function stashDeferredTerminalBatches(
  sessionId: string,
  batches: PendingFrontendBatch[],
  ackDropped?: (pending: PendingFrontendBatch) => void,
): void {
  if (batches.length === 0) return;
  const next = [...(terminalDeferredBatches.get(sessionId) ?? []), ...batches];
  const trimmed = trimOldestBatchesToByteCap(next, TERMINAL_BATCH_RETAINED_MAX_BYTES);
  if (trimmed.needsScrollbackResync) {
    terminalScrollbackResyncNeeded.add(sessionId);
    for (const pending of trimmed.dropped) {
      ackDropped?.(pending);
    }
  }
  if (trimmed.retained.length > 0) {
    terminalDeferredBatches.set(sessionId, trimmed.retained);
  } else {
    terminalDeferredBatches.delete(sessionId);
  }
}

class TerminalRawTail {
  private buffer?: Uint8Array;
  private end = 0;
  private length = 0;

  append(chunk: Uint8Array): void {
    if (!chunk.length) return;
    const buffer = this.buffer ??= new Uint8Array(TERMINAL_RAW_TAIL_MAX_BYTES);
    if (chunk.length >= buffer.length) {
      buffer.set(chunk.subarray(chunk.length - buffer.length));
      this.length = buffer.length;
      this.end = 0;
      return;
    }
    const first = Math.min(chunk.length, buffer.length - this.end);
    if (first === chunk.length) buffer.set(chunk, this.end);
    else {
      buffer.set(chunk.subarray(0, first), this.end);
      buffer.set(chunk.subarray(first));
    }
    this.end = (this.end + chunk.length) % buffer.length;
    this.length = Math.min(this.length + chunk.length, buffer.length);
  }

  snapshot(): Uint8Array {
    const buffer = this.buffer;
    if (!buffer) return new Uint8Array();
    if (this.length < buffer.length || this.end === 0) return buffer.slice(0, this.length);
    const ordered = new Uint8Array(this.length);
    ordered.set(buffer.subarray(this.end));
    ordered.set(buffer.subarray(0, this.end), buffer.length - this.end);
    return ordered;
  }
}

export function rememberTerminalRawTail(sessionId: string, chunk: Uint8Array): void {
  if (chunk.byteLength === 0) return;
  // Do not resurrect the raw tail for a session that was evicted while mounted;
  // its Terminal is about to be disposed and this entry would leak (FE-N1).
  if (isSessionEvictedWhileMounted(sessionId)) return;
  let tail = terminalRawTailBySession.get(sessionId);
  if (!tail) terminalRawTailBySession.set(sessionId, tail = new TerminalRawTail());
  tail.append(chunk);
}

export function replaceTerminalRawTail(sessionId: string, scrollback: Uint8Array): void {
  if (isSessionEvictedWhileMounted(sessionId)) return;
  const tail = new TerminalRawTail();
  tail.append(scrollback);
  terminalRawTailBySession.set(sessionId, tail);
}

export function findLastSubarray(haystack: Uint8Array, needle: Uint8Array): number {
  if (needle.byteLength === 0) return haystack.byteLength;
  if (needle.byteLength > haystack.byteLength) return -1;

  // Knuth-Morris-Pratt keeps recovery linear even when terminal output and the
  // remembered tail contain long repeated runs (for example progress bars).
  const prefix = new Uint32Array(needle.byteLength);
  for (let index = 1, matched = 0; index < needle.byteLength; index += 1) {
    while (matched > 0 && needle[index] !== needle[matched]) {
      matched = prefix[matched - 1];
    }
    if (needle[index] === needle[matched]) {
      matched += 1;
    }
    prefix[index] = matched;
  }

  let lastMatch = -1;
  for (let index = 0, matched = 0; index < haystack.byteLength; index += 1) {
    while (matched > 0 && haystack[index] !== needle[matched]) {
      matched = prefix[matched - 1];
    }
    if (haystack[index] === needle[matched]) {
      matched += 1;
    }
    if (matched === needle.byteLength) {
      lastMatch = index - needle.byteLength + 1;
      matched = prefix[matched - 1];
    }
  }
  return lastMatch;
}

export type TerminalScrollbackRecoveryPlan =
  | { action: "append"; data: Uint8Array }
  | { action: "initial-replay"; data: Uint8Array }
  | { action: "replace"; data: Uint8Array }
  | { action: "rebuild-truncated"; data: Uint8Array };

/**
 * Raw PTY scrollback is a byte ring, not a VT terminal-state snapshot. A ring
 * whose startOffset is greater than zero can begin inside UTF-8 or a control
 * sequence. Prefer an exact delta; if the ring has passed our cursor, parse it
 * in an offscreen terminal and install the prepared frame atomically.
 */
export function planTerminalScrollbackRecovery(
  scrollback: Uint8Array,
  startOffset: number,
  endOffset: number,
  synchronizedEnd: number,
  knownTail?: Uint8Array,
  persistedEnd?: number,
): TerminalScrollbackRecoveryPlan {
  const cursorIsInsideSnapshot = synchronizedEnd >= startOffset
    && synchronizedEnd <= endOffset
    && synchronizedEnd > 0;
  if (cursorIsInsideSnapshot) {
    const relativeOffset = Math.max(
      0,
      Math.min(scrollback.byteLength, Math.trunc(synchronizedEnd - startOffset)),
    );
    return { action: "append", data: scrollback.slice(relativeOffset) };
  }

  // A known absolute cursor outside this ring disproves overlap, even if
  // repetitive PTY output happens to contain the same byte suffix again.
  if (synchronizedEnd === 0 && knownTail && knownTail.byteLength > 0) {
    const tailStart = findLastSubarray(scrollback, knownTail);
    if (tailStart >= 0) {
      return {
        action: "append",
        data: scrollback.slice(tailStart + knownTail.byteLength),
      };
    }
  }

  if (startOffset === 0 || (persistedEnd !== undefined && startOffset <= persistedEnd && persistedEnd <= endOffset)) {
    return {
      action: synchronizedEnd === 0 ? "initial-replay" : "replace",
      data: scrollback,
    };
  }
  return { action: "rebuild-truncated", data: scrollback };
}

export function sliceBatchAfterScrollbackOffset(
  batch: FrontendDataBatch,
  data: Uint8Array,
  synchronizedEnd: number,
): Uint8Array {
  const skipped = Math.max(
    0,
    Math.min(data.byteLength, Math.trunc(synchronizedEnd - batch.scrollbackStart)),
  );
  return skipped === 0 ? data : data.slice(skipped);
}

export interface TerminalCacheEvictionOptions {
  preserveInputQueue?: boolean;
}

export function evictTerminalCache(
  sessionId: string,
  options: TerminalCacheEvictionOptions = {},
): void {
  const cached = termCache.get(sessionId);
  if (cached) {
    cached.unlistenExit?.();
    cached.disposeRenderer?.();
    cancelTerminalBufferWrites(cached.term); cached.term.dispose();
    termCache.delete(sessionId);
    // Cache hit: the Terminal was already disposed here, so there is nothing for
    // a later unmount to leak. Clear any stale mark defensively.
    sessionsEvictedWhileMounted.delete(sessionId);
    if (import.meta.env.DEV) {
      console.log(`[mycmux-diag xterm:${sessionId}] cache_evict`);
    }
  } else if (liveTerms.has(sessionId)) {
    // Cache miss: the Terminal is still mounted (the *active* tab is being
    // closed) and has not been cached yet. Mark it so that the eventual unmount
    // disposes the Terminal instead of re-caching it into termCache (FE-N1).
    sessionsEvictedWhileMounted.add(sessionId);
    if (import.meta.env.DEV) {
      console.log(`[mycmux-diag xterm:${sessionId}] cache_evict_mounted`);
    }
  } else if (import.meta.env.DEV) {
    console.log(`[mycmux-diag xterm:${sessionId}] cache_evict_absent`);
  }
  terminalSizeCache.delete(sessionId);
  terminalWriteCounters.delete(sessionId);
  if (!options.preserveInputQueue) {
    const inputQueue = terminalInputQueues.get(sessionId);
    if (inputQueue) {
      inputQueue.cancelled = true;
      inputQueue.pending.length = 0;
    }
    terminalInputQueues.delete(sessionId);
  }
  terminalDeferredBatches.delete(sessionId);
  terminalInputFailureToastAt.delete(sessionId);
  terminalRawTailBySession.delete(sessionId);
  terminalScrollbackResyncNeeded.delete(sessionId);
  terminalInitialReplayMarkers.get(sessionId)?.dispose();
  terminalInitialReplayMarkers.delete(sessionId);
  const evictedTurnMarks = terminalTurnMarks.get(sessionId);
  if (evictedTurnMarks) {
    terminalTurnMarks.delete(sessionId);
    for (const mark of evictedTurnMarks) {
      mark.marker.dispose();
    }
  }
  terminalOutputDecoders.delete(sessionId);
  for (const cleanup of terminalEvictionCleanups) {
    cleanup(sessionId);
  }
}

export function getTerminalWriteCounter(sessionId: string): number {
  return terminalWriteCounters.get(sessionId) ?? 0;
}

export function bumpTerminalWriteCounter(sessionId: string): void {
  // Don't resurrect a counter for a session that was evicted while mounted; its
  // Terminal is about to be disposed and this entry would leak (FE-N1).
  if (isSessionEvictedWhileMounted(sessionId)) return;
  terminalWriteCounters.set(sessionId, (terminalWriteCounters.get(sessionId) ?? 0) + 1);
}

/**
 * Decide, on Terminal unmount, whether to re-cache the Terminal (normal path,
 * e.g. tab switch or pane hidden) or dispose it (active-tab close, where
 * evictTerminalCache already ran and missed the cache). Returns which action
 * was taken. Consumes the "evicted while mounted" mark so it never lingers.
 *
 * This is the single source of truth for the cache-or-dispose decision so it can
 * be unit-tested without mounting XTermWrapper (FE-N1 regression coverage).
 */
export function cacheOrDisposeOnUnmount(
  sessionId: string,
  entry: CachedTerm,
): "cached" | "disposed" {
  if (sessionsEvictedWhileMounted.delete(sessionId)) {
    entry.unlistenExit?.();
    entry.disposeRenderer?.();
    cancelTerminalBufferWrites(entry.term); entry.term.dispose();
    if (import.meta.env.DEV) {
      console.log(`[mycmux-diag xterm:${sessionId}] unmount_dispose_evicted`);
    }
    return "disposed";
  }
  termCache.set(sessionId, entry);
  while (termCache.size > MAX_CACHED_TERMINALS) {
    const oldestSessionId = termCache.keys().next().value as string | undefined;
    if (!oldestSessionId) break;
    // The PTY stays alive when only its rendered Terminal leaves the LRU.
    // Preserve an in-flight paste/key queue so a later remount cannot overtake it.
    evictTerminalCache(oldestSessionId, { preserveInputQueue: true });
  }
  return "cached";
}
