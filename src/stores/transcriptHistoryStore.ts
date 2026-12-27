import { shallow } from "zustand/shallow";
import { useComposerStore } from "./composerStore";
import { useLiveBriefStore } from "./liveBriefStore";
import { useRecentInputStore } from "./recentInputStore";
import { useSessionAttentionStore } from "./sessionAttentionStore";
import {
  closeTranscriptHistory, openTranscriptHistory, readTranscriptHistoryPage,
  refreshTranscriptHistoryTail, readTranscriptHistoryBody, readTranscriptHistoryImage, heartbeatTranscriptHistory,
  type ArchiveItem, type LiveSessionBrief, type TranscriptDescriptor, type TranscriptPage, type TranscriptBodyPage,
} from "../lib/livebrief";

export const ARCHIVE_PAGE_LIMIT = 5;
// The most pages a conversation may hold when most of them are tool work it does not draw.
export const ARCHIVE_WORK_PAGE_LIMIT = 30;
export const isArchiveTool = (item: ArchiveItem) => item.kind === "toolCall" || item.kind === "toolResult";
// Leave space for React/Markdown/DOM above UTF-16 cached text in the 32 MiB target.
export const ARCHIVE_CACHE_BYTES = 12 * 1024 * 1024;
const encoder = new TextEncoder();
type Direction = "older" | "newer" | "initial";
type LoadOptions = { navigate?: boolean; fill?: boolean };
export interface HistoryState {
  descriptor: TranscriptDescriptor;
  status: "opening" | "ready" | "error" | "frozen" | "closed";
  readerId: string | null;
  sourceGeneration: string | null;
  items: readonly ArchiveItem[];
  pages: readonly TranscriptPage[];
  olderCursor: string | null;
  newerCursor: string | null;
  continuation: string | null;
  reachedStart: boolean;
  reachedFence: boolean;
  workOnly?: boolean;
  loading: Direction | null;
  following: boolean;
  newTail: boolean;
  error: string | null;
  /** Why the read before this automatic retry failed. */
  retrying?: string | null;
  notice: string | null;
  version: number;
}
interface CachedPage { owner: string; key: string; page: TranscriptPage; bytes: number; pins: number; cursor?: string }
const cache = new Map<string, CachedPage>();
let cacheBytes = 0;
let connectionSequence = 0;
let sliceSequence = 0;
const connections = new Map<string, Connection>();
const activeReaders = new Set<TranscriptHistoryReader>();
export const descriptorKey = (d: TranscriptDescriptor): string => JSON.stringify([d.ptySessionId, d.tabId, d.expectedAgentKind, d.expectedAgentSessionId]);
const sameDescriptor = (a: TranscriptDescriptor, b: TranscriptDescriptor) => descriptorKey(a) === descriptorKey(b);
const errorCode = (error: unknown) => {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
  return String(error).replace(/^Error: /, "");
};
// A reader above the tail may recover a lost lease, but a changed source
// or identity must not discard its anchor through ordinary navigation.
export const canRetryHistoryRead = (state: HistoryState): boolean => state.following ||
  ["cursorExpired", "readerClosed", "readError", "recordMissing", "unlinked", "unavailable"].includes(state.error ?? "");
const pause = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));
class TailCacheFull extends Error {}
function admit(key: string, page: TranscriptPage, owner: string): CachedPage {
  const known = cache.get(key);
  if (known) { cache.delete(key); cache.set(key, known); return known; }
  const bytes = encoder.encode(JSON.stringify(page)).byteLength;
  // Make replacement space before admitting the reply. Selected/visible anchor
  // pages stay pinned; distant ends of unselected windows may be reloaded.
  while (cacheBytes + bytes > ARCHIVE_CACHE_BYTES || cache.size >= 1024) {
    const cold = [...cache.values()].find(e => e.pins === 0);
    if (cold) { cache.delete(cold.key); cacheBytes -= cold.bytes; continue; }
    if (![...activeReaders].some(reader => reader.releaseDistantPage())) break;
  }
  for (const [coldKey, cold] of cache) {
    if (cacheBytes + bytes <= ARCHIVE_CACHE_BYTES && cache.size<1024) break;
    if (cold.pins === 0) { cache.delete(coldKey); cacheBytes -= cold.bytes; }
  }
  if (cacheBytes + bytes > ARCHIVE_CACHE_BYTES || cache.size >= 1024) throw new Error("readerBusy");
  const entry = { key, page, bytes, pins: 0, owner }; cache.set(key, entry); cacheBytes += bytes; return entry;
}

// Keep the same bounds as a single reply from the archive. Count the original
// envelopes too, so joining slices never understates their UTF-8 cost.
const TAIL_ITEMS = 100;
const TAIL_BYTES = 512 * 1024;
function joinTail(last: CachedPage, incoming: CachedPage): CachedPage | undefined {
  const bytes = last.bytes + incoming.bytes;
  const before = last.page, after = incoming.page;
  if (before.items.length + after.items.length > TAIL_ITEMS || bytes > TAIL_BYTES) return;
  // Other readers may still be displaying either immutable page. Only trade
  // in entries whose pins belong exclusively to this window.
  const retiring = [last, incoming].filter(e => e.pins === (e === last ? 1 : 0) && cache.get(e.key) === e);
  const nextBytes = cacheBytes + bytes - retiring.reduce((n, e) => n + e.bytes, 0);
  if (nextBytes > ARCHIVE_CACHE_BYTES || cache.size - retiring.length >= 1024) return;
  const page = { ...after, olderCursor: before.olderCursor, reachedStart: before.reachedStart,
    items: before.items.concat(after.items) };
  const key = incoming.owner + ":tail-window:" + ++sliceSequence;
  const joined = { owner: incoming.owner, key, page, bytes, pins: 1 };
  for (const retired of retiring) cache.delete(retired.key);
  last.pins--;
  cache.set(key, joined);
  cacheBytes = nextBytes;
  return joined;
}

function appendInOrder(rows: readonly ArchiveItem[], added: ArchiveItem[]): readonly ArchiveItem[] | undefined {
  let previous = rows[rows.length - 1];
  const ids = new Set<string>();
  for (const item of added) {
    if (ids.has(item.occurrenceId) || (previous && (BigInt(item.sourceStart) < BigInt(previous.sourceStart)
      || (item.sourceStart === previous.sourceStart && item.slot <= previous.slot)))) return;
    ids.add(item.occurrenceId);
    previous = item;
  }
  return rows.some(item => ids.has(item.occurrenceId)) ? undefined : rows.concat(added);
}

function inputMarker(d: TranscriptDescriptor, brief: LiveSessionBrief | undefined) {
  if (!brief || brief.ptySessionId !== d.ptySessionId || brief.agentKind !== d.expectedAgentKind
    || brief.agentSessionId !== d.expectedAgentSessionId) return;
  const { serviceEpoch, ptyInstanceId, ptyGeneration, ptyInputRevision } = brief;
  return { serviceEpoch, ptyInstanceId, ptyGeneration, ptyInputRevision };
}

/** One backend lease and queue per exact source in this webview. Viewports,
 * retained windows and follow intent belong to each consumer, never here. */
class Connection {
  readonly key: string;
  readonly consumers = new Set<TranscriptHistoryReader>();
  readonly initial: Promise<void>;
  private readonly firstPage: Promise<void>;
  private initialEntry: CachedPage | null = null;
  private initialKey: string | null = null;
  private initialContinuation: string | null = null;
  private initialComplete = false;
  private initialFailure: string | null = null;
  private initialCursor: string | null = null;
  startCursor: string | null = null;
  // Unlike a historical window's forward cursor, this starts at a known EOF.
  tailCursor: string | null = null;
  latestCursor: string | null = null;
  private latestFence = 0n;
  readerId: string | null = null;
  closed = false;
  private queue: Promise<unknown> = Promise.resolve();
  private inFlight = new Map<string, Promise<CachedPage>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private heartbeatAt=0;
  private hiddenTimer: ReturnType<typeof setInterval> | null = null;
  private renewing = false;
  private progressAt = Date.now();
  private running = false;
  private lastTick = Date.now();
  invalidate(): void {
    if (connections.get(descriptorKey(this.descriptor)) === this) connections.delete(descriptorKey(this.descriptor));
  }
  private pendingPage: TranscriptPage | null = null;
  private readonly openedAt = Date.now();
  private inputBaseline: ReturnType<typeof inputMarker>;
  // The normal archive walker yields after 2,048 entries or 50 ms. A small
  // missing tree never needs a locatingRecord continuation.
  get locatingRecord(): boolean {
    return this.pendingPage?.diagnostics.some(d => d.reason === "locatingRecord") ?? false;
  }
  hasRecordHint(): boolean {
    const { ptySessionId } = this.descriptor;
    if (useComposerStore.getState().dashboardSentAtBySession[ptySessionId] > this.openedAt) return true;
    const brief = useLiveBriefStore.getState().briefsBySession[ptySessionId];
    if (brief) {
      const input = inputMarker(this.descriptor, brief);
      if (!input) return false;
      if (brief.telemetryHealth === "live" && (brief.lastSuccessfulReadAt ?? 0) > this.openedAt) return true;
      // A first brief can arrive late. Only an increase on the same PTY
      // signals new input, including input sent through another window.
      const base = this.inputBaseline ??= input;
      if (input.serviceEpoch !== base.serviceEpoch || input.ptyInstanceId !== base.ptyInstanceId
        || input.ptyGeneration !== base.ptyGeneration) return false;
      if (input.ptyInputRevision > base.ptyInputRevision) return true;
    }
    const recent = useRecentInputStore.getState().recentBySession[ptySessionId]?.at;
    const hook = useSessionAttentionStore.getState().statusSignalsBySession[ptySessionId]?.hookTurnActiveAt;
    return (recent ?? 0) > this.openedAt || (hook ?? 0) > this.openedAt;
  }
  private waits = new Map<ReturnType<typeof setTimeout>, () => void>();
  private resumeJob?: () => void;
  private observed(): boolean {
    return !(typeof document !== "undefined" && document.hidden) && [...this.consumers].some(reader => reader.visible);
  }
  // There is at most one scheduled IPC job. Keep its signed continuation while the last reader is hidden.
  private async waitForReader(): Promise<void> {
    while (!this.closed && !this.observed()) {
      await new Promise<void>(resume => { this.resumeJob = resume; });
    }
    if (this.closed) throw new Error("cursorExpired");
  }
  private async renewHiddenLease(): Promise<void> {
    if (this.closed || this.observed() || !this.readerId || this.renewing || this.running) return;
    const historical = [...this.consumers].filter(r => !r.snapshot.following && r.snapshot.status === "ready");
    if (!historical.length) return;
    this.renewing = true;
    const contexts = historical.map(r => ({ r, valid: r.captureRequest(this) }));
    try {
      const beat = await heartbeatTranscriptHistory(this.readerId);
      // A conversation asks again, and reads what was added, once it is back on screen.
      if (beat.hasNewBytes) for (const { r, valid } of contexts) if (valid() && !r.skipsRows()) r.markTail(this);
    } catch (error) {
      for (const { r, valid } of contexts) if (valid()) r.report(error, this);
    } finally {
      this.renewing = false;
    }
  }
  visibilityChanged(): void {
    if (!this.observed()) {
      if (this.timer !== null) clearInterval(this.timer);
      this.timer = null;
      if (this.hiddenTimer === null && [...this.consumers].some(r => !r.snapshot.following)) {
        this.hiddenTimer = setInterval(() => { void this.renewHiddenLease(); }, 120_000);
      }
      return;
    }
    if (this.hiddenTimer !== null) clearInterval(this.hiddenTimer);
    this.hiddenTimer = null;
    if (this.timer === null) this.timer = setInterval(() => { void this.poll(); }, 1500);
    if (this.resumeJob) {
      this.progressAt = Date.now();
      this.resumeJob();
      this.resumeJob = undefined;
    }
  }
  private wait(ms: number): Promise<void> {
    return new Promise(resolve => { const timer = setTimeout(() => { this.waits.delete(timer); resolve(); }, ms); this.waits.set(timer, resolve); });
  }
  // The queue owns the entire backend job, including slices after a consumer
  // hides or leaves. No other page/tail request can strand its continuation.
  private async finishJob(page: TranscriptPage): Promise<TranscriptPage> {
    this.pendingPage = page.scanContinuation ? page : null;
    while (page.scanContinuation) {
      if (this.closed) throw new Error("cursorExpired");
      const incomplete = page.diagnostics.some(d => d.reason === "incompleteRecord");
      await this.wait(incomplete ? 1500 : 0);
      // A signed, finite scan already owns the lease and must drain. Waiting
      // for an unfinished line is different: it can repeat indefinitely.
      if (incomplete && !this.observed()) await this.waitForReader();
      if (this.closed) throw new Error("cursorExpired");
      this.progressAt = Date.now();
      page = await this.read(() => readTranscriptHistoryPage(this.readerId!, page.scanContinuation!));
      if (this.closed) throw new Error("cursorExpired");
      this.pendingPage = page.scanContinuation ? page : null;
    }
    return page;
  }
  private async read<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      if (this.closed) throw new Error("cursorExpired");
      try { return await work(); }
      catch (error) {
        if (errorCode(error) !== "readerBusy" || attempt >= 2) throw error;
        await this.wait(Math.min(2000, 250 * 2 ** attempt));
        if ((!this.pendingPage || this.pendingPage.diagnostics.some(d => d.reason === "incompleteRecord"))
          && !this.observed()) await this.waitForReader();
      }
    }
  }
  constructor(readonly descriptor: TranscriptDescriptor, shared: boolean) {
    // Every new scan replaces this connection, consuming all earlier hints.
    this.inputBaseline = inputMarker(descriptor, useLiveBriefStore.getState().briefsBySession[descriptor.ptySessionId]);
    this.key = `${descriptorKey(descriptor)}:${++connectionSequence}`;
    if (shared) connections.set(descriptorKey(descriptor), this);
    let firstReady!: () => void, firstFailed!: (error: unknown) => void;
    this.firstPage = new Promise<void>((resolve, reject) => { firstReady=resolve; firstFailed=reject; });
    this.initial = this.schedule(async () => {
      const page = await openTranscriptHistory(descriptor);
      this.readerId = page.readerId;
      if (this.closed) { void closeTranscriptHistory(page.readerId).catch(() => {}); throw new Error("cursorExpired"); }
      if (page.scanContinuation) {
        this.initialContinuation=page.scanContinuation;
        const key=`${this.key}:page:${this.initialContinuation}`;
        // Publish bounded first rows immediately. The connection still owns
        // the job; consumers await its final reply rather than driving it.
        const pending=this.initial.then(()=>{
          const entry=this.initialEntry ?? (this.initialKey ? cache.get(this.initialKey) : null);this.initialEntry=null;
          if(entry)return entry;
          if(!this.initialCursor)throw new Error("cursorExpired");
          return this.request(this.initialCursor);
        }).finally(()=>this.inFlight.delete(key));
        this.inFlight.set(key,pending);void pending.catch(()=>{});
        this.pendingPage=page!;
        try {
          this.initialEntry=admit(`${this.key}:initial:partial`,page,this.key);this.initialKey=this.initialEntry.key;
          this.initialCursor=page.latestCursor;this.rememberFence(page!);firstReady();
        } catch(error) { firstFailed(error); }
      }
      const complete = await this.finishJob(page!);
      if(this.closed)throw new Error("cursorExpired");
      this.initialCursor = complete.latestCursor;
      this.rememberFence(complete);
      const key=this.initialContinuation ? `${this.key}:page:${this.initialContinuation}` : `${this.key}:initial`;
      this.initialEntry=admit(key,complete,this.key);this.initialKey=key;this.initialComplete=true;firstReady();
    });
    // A pre-open may be disposed before a UI subscribes.
    const failed=(error:unknown)=>{
      this.initialFailure=errorCode(error);firstFailed(error);
      // A failed continuation still owns a lease. Do not occupy a reader
      // slot for the whole retry interval or while waiting for manual retry.
      if (this.readerId && this.locatingRecord && (this.initialFailure === "recordMissing" || this.initialFailure === "ambiguousSource")) {
        void closeTranscriptHistory(this.readerId).catch(() => {});
        this.readerId = null;
      }
      if(connections.get(descriptorKey(this.descriptor))===this)connections.delete(descriptorKey(this.descriptor));
    };
    void this.initial.catch(failed);void this.firstPage.catch(failed);
  }
  private rememberFence(page: TranscriptPage): void {
    if (BigInt(page.snapshotEnd) < this.latestFence) return;
    if (BigInt(page.snapshotEnd) > this.latestFence) this.tailCursor = null;
    if (page.reachedFence && !page.scanContinuation && page.newerCursor) this.tailCursor = page.newerCursor;
    if (page.startCursor) this.startCursor = page.startCursor;
    if (page.latestCursor) this.latestCursor = page.latestCursor;
    this.latestFence = BigInt(page.snapshotEnd);
  }
  // A fresh, validated empty tail may take a historical viewport back to
  // the original end. Never reuse a partial page, an older fence or a warning.
  unchangedEnd(sample: TranscriptPage): CachedPage | undefined {
    const cached = this.initialKey ? cache.get(this.initialKey) : undefined;
    const initial = cached?.page;
    if (!initial || !initial.reachedFence || initial.scanContinuation || initial.diagnostics.length
      || !sample.reachedFence || sample.scanContinuation || sample.diagnostics.length || sample.items.length
      || sample.readerId !== initial.readerId || sample.sourceGeneration !== initial.sourceGeneration
      || sample.snapshotEnd !== initial.snapshotEnd || BigInt(sample.snapshotEnd) !== this.latestFence
      || !sample.latestCursor || sample.latestCursor !== initial.latestCursor || sample.latestCursor !== this.latestCursor) return;
    return cached;
  }
  async getInitial(): Promise<CachedPage> {
    await this.firstPage;
    // Initial is reusable only until this connection has observed a newer fence.
    const cached = this.initialEntry ?? (this.initialKey ? cache.get(this.initialKey) : null); this.initialEntry = null;
    if (cached && BigInt(cached.page.snapshotEnd) === this.latestFence && (!cached.page.scanContinuation || !this.initialComplete)) return cached;
    const cursor=this.latestCursor??this.initialCursor;
    if (!cursor) throw new Error("cursorExpired");
    return this.request(cursor);
  }
  private schedule<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      if (this.closed) throw new Error("cursorExpired");
      if (!this.observed()) await this.waitForReader();
      this.running = true;
      this.progressAt = Date.now();
      try { return await work(); }
      finally { this.running = false; }
    });
    this.queue = result.then(() => undefined, () => undefined); return result;
  }
  request(cursor: string, tail = false): Promise<CachedPage> {
    const key = `${this.key}:${tail ? "tail" : "page"}:${cursor}`;
    if (!tail) { const hit = cache.get(key); if (hit && !hit.page.scanContinuation) return Promise.resolve(hit); }
    const pending = this.inFlight.get(key); if (pending) return pending;
    if (!tail && cursor===this.initialContinuation) {
      // A hidden consumer may resume after the final cached reply was evicted.
      // Reload the validated initial snapshot, never replay a retired job token.
      if(this.initialComplete && this.initialCursor)return this.request(this.initialCursor);
      if(this.initialFailure && this.initialFailure!=="readerBusy")return Promise.reject(new Error(this.initialFailure));
      if(this.initialFailure==="readerBusy" && !this.pendingPage && this.initialCursor)return this.request(this.initialCursor);
    }
    const request = this.schedule(async () => {
      if (!this.readerId) await this.initial;
      const resumed=this.pendingPage ? await this.finishJob(this.pendingPage) : null;
      if(resumed && this.initialContinuation && !this.initialComplete) {
        this.initialCursor=resumed.latestCursor;this.initialComplete=true;this.initialFailure=null;this.rememberFence(resumed);
      }
      const sampled = !tail && cursor===this.initialContinuation && resumed ? resumed
        : tail ? await refreshTranscriptHistoryTail(this.readerId!, cursor)
        : cursor === this.startCursor ? await this.read(() => readTranscriptHistoryPage(this.readerId!, cursor))
        : await readTranscriptHistoryPage(this.readerId!, cursor);
      if (this.closed) throw new Error("cursorExpired");
      const page = await this.finishJob(sampled);
      if (this.closed) throw new Error("cursorExpired");
      this.rememberFence(page);
      // Tail sampling must not be memoized: the same old fence can grow.
      let entry: CachedPage;
      try { entry = admit(tail || page.scanContinuation ? `${key}:slice:${++sliceSequence}` : key, page, this.key); }
      catch (error) {
        if (tail && page.items.length && errorCode(error) === "readerBusy") throw new TailCacheFull("readerBusy");
        throw error;
      }
      entry.cursor = cursor;
      return entry;
    }).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, request); return request;
  }
  image(itemId: string, signal: AbortSignal): Promise<ArrayBuffer> {
    return this.schedule(() => this.read(() => {
      if (signal.aborted) throw new Error("cursorExpired");
      return readTranscriptHistoryImage(this.descriptor, itemId);
    }));
  }
  body(bodyRef: string, cursor: string | null, signal?: AbortSignal): Promise<TranscriptBodyPage> {
    return this.schedule(async () => {
      let page: TranscriptBodyPage;
      do {
        if (this.closed || signal?.aborted) throw new Error("cursorExpired");
        page = await this.read(() => readTranscriptHistoryBody(this.readerId!, bodyRef, cursor));
        cursor = page.cursor;
        if (page.validationPending) await pause();
      } while (page.validationPending && cursor);
      return page;
    });
  }
  /** What was written after the last known end. Undefined when one small read cannot tell. */
  private async added(): Promise<readonly ArchiveItem[] | undefined> {
    if (!this.tailCursor || ![...this.consumers].some(r => r.skipsRows())) return undefined;
    const page = await this.request(this.tailCursor, true).then(entry => entry.page, () => null);
    return page?.reachedFence && !page.scanContinuation ? page.items : undefined;
  }
  private async poll(): Promise<void> {
    const now = Date.now();
    const resumed = now - this.lastTick > 5000;
    this.lastTick = now;
    if (this.closed || (typeof document !== "undefined" && document.hidden)) return;
    const visible = [...this.consumers].filter(r => r.visible);
    if (!visible.length) return;
    // An unresolved IPC from before suspend must not own the queue forever.
    // Regular ticks mean the reader may simply be slow. A new slice started
    // after the gap is already making progress and must keep its lease.
    if (resumed && this.running && now - this.progressAt >= 5000) {
      this.invalidate();
      for (const reader of visible) reader.recoverStalled(this);
      return;
    }
    if (this.polling || this.running) return;
    for (const reader of visible) reader.resumeFollow();
    const ready = visible.filter(r => r.snapshot.status === "ready" && !r.snapshot.loading && !r.snapshot.error);
    const readers = ready.filter(r => r.canAppendTail() && r.snapshot.reachedFence);
    const first = readers[0];
    if (!first?.snapshot.newerCursor) {
      if (!ready.length || !this.readerId || now - this.heartbeatAt < 1500) return;
      this.heartbeatAt=Date.now();this.polling=true;
      const contexts=ready.map(r=>({r,valid:r.captureRequest(this)}));
      try {const beat=await this.schedule(()=>heartbeatTranscriptHistory(this.readerId!));if(beat.hasNewBytes){const added=await this.added();for(const r of this.consumers)r.markTail(this,added);}}
      catch(error){for(const {r,valid} of contexts)if(valid())r.report(error, this);}finally{this.polling=false;}
      return;
    }
    this.polling = true;
    const contexts=readers.map(r=>({r,valid:r.captureRequest(this)}));
    try {
      const cursor = first.snapshot.newerCursor;
      const page = await this.request(cursor, true);
      if (this.closed) return;
      for (const {r:reader,valid} of contexts) {
        if(!valid())continue;
        // A tail covers only its signed starting cursor. Lagging views sample
        // their own fence; an empty fanout must never skip their missing range.
        const ownCursor = reader.snapshot.newerCursor;
        if (!ownCursor || !reader.belongsTo(this)) continue;
        const ownPage = ownCursor === cursor ? page : await this.request(ownCursor, true);
        if (this.closed) return;
        await reader.receiveTail(ownPage, this, ownCursor);
      }
      if(page.page.items.length)for(const r of ready)if(!readers.includes(r))r.markTail(this,page.page.items);
    } catch (error) { for (const {r,valid} of contexts) if(valid())r.report(error, this); }
    finally { this.polling = false; }
  }
  detach(reader: TranscriptHistoryReader): void {
    this.consumers.delete(reader);
    if (this.consumers.size) { this.visibilityChanged(); return; }
    this.closed = true;
    this.resumeJob?.();
    this.resumeJob = undefined;
    for (const [timer, resolve] of this.waits) { clearTimeout(timer); resolve(); }
    this.waits.clear();
    if (this.timer) clearInterval(this.timer);
    if (this.hiddenTimer !== null) clearInterval(this.hiddenTimer);
    this.hiddenTimer = null;
    this.timer = null;
    if (connections.get(descriptorKey(this.descriptor)) === this) connections.delete(descriptorKey(this.descriptor));
    if (this.readerId) void closeTranscriptHistory(this.readerId).catch(() => {});
    this.initialEntry=null;
    // Tokens belong to the closed lease; no future connection can reuse them.
    for (const [key,entry] of cache) if(key.startsWith(`${this.key}:`)) {cache.delete(key);cacheBytes-=entry.bytes;}
  }
}
function connection(d: TranscriptDescriptor, shared = true): Connection {
  return shared ? connections.get(descriptorKey(d)) ?? new Connection(d, true) : new Connection(d, false);
}

/** Per-consumer bounded source window. No PTY command is available here. */
export class TranscriptHistoryReader {
  private listeners = new Set<() => void>();
  private retained: CachedPage[] = [];
  private conn: Connection;
  private sequence = 0;
  private searchSequence = 0;
  private bindingSequence = 0;
  private beforeMutation: ((replacementId?: string) => void) | null = null;
  private selection = false;
  private dashboardColumn = false;
  private draws: ((item: ArchiveItem) => boolean) | null = null;
  private undrawn: { start: boolean; fence: boolean; work: boolean } | null = null;
  private tailPaused = false;
  private pendingBinding: TranscriptDescriptor | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private retryDelay = 1500;
  private partial: CachedPage | null = null;
  private continuationDirection: Direction = "initial";
  private anchorId: string | null = null;
  visible = true;
  snapshot: HistoryState;
  constructor(descriptor: TranscriptDescriptor) {
    this.snapshot = { descriptor, status: "opening", readerId: null, sourceGeneration: null, items: [], pages: [], olderCursor: null, newerCursor: null, continuation: null, reachedStart: false, reachedFence: false, loading: "initial", following: true, newTail: false, error: null, notice: null, version: 0 };
    this.conn = connection(descriptor); this.conn.consumers.add(this); this.conn.visibilityChanged();
    activeReaders.add(this); void this.initialize();
  }
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  getSnapshot = (): HistoryState => this.snapshot;
  setBeforeMutation(callback: ((replacementId?: string) => void) | null): void { this.beforeMutation = callback; }
  private update(patch: Partial<HistoryState>): void {
    if (this.snapshot.status === "closed") return;
    this.snapshot = { ...this.snapshot, ...patch, version: this.snapshot.version + 1 };
    for (const listener of this.listeners) listener();
  }
  belongsTo(conn: Connection): boolean {
    return this.conn === conn && this.snapshot.status !== "closed" && sameDescriptor(this.snapshot.descriptor, conn.descriptor);
  }
  private current(seq: number, conn: Connection): boolean { return seq === this.sequence && this.belongsTo(conn); }
  captureRequest(conn = this.conn): () => boolean { const seq=this.sequence; return () => this.current(seq,conn); }
  setAnchor(id: string | null): void { this.anchorId = id; }
  // Both cache pressure and the five-page cap remove only an endpoint.
  // A directional extension must keep the edge it extends and the viewport
  // anchor; otherwise no contiguous replacement window exists yet.
  private distantPageIndex(direction: Direction | null = this.snapshot.loading, preserveAnchor = true): number {
    const protectedIndex = this.retained.findIndex(e => e.page.items.some(i => i.occurrenceId === this.anchorId));
    const end = this.retained.length - 1;
    const index = direction === "older" ? end : direction === "newer" ? 0
      : protectedIndex === 0 ? end : protectedIndex === end || this.snapshot.following ? 0 : end;
    return preserveAnchor && protectedIndex === index ? -1 : index;
  }
  // Keep both signed cursors and the context nearest the next message at either end.
  private releaseUndrawnPage(): boolean {
    if (!this.draws || this.retained.length < 3 || this.snapshot.items.some(this.draws)) return false;
    this.retained.splice(Math.floor(this.retained.length / 2), 1)[0].pins--;
    return true;
  }
  releaseDistantPage(): boolean {
    if (this.selection || this.retained.length <= 1) return false;
    const { loading, following } = this.snapshot;
    if (this.dashboardColumn && !following && loading !== "older") return false;
    this.beforeMutation?.();
    if (loading === "older" && following && this.releaseUndrawnPage()) {
      this.publishWindow(this.retained[this.retained.length - 1].page);
      return true;
    }
    // Latest explicitly replaces the reading anchor, even if it was on page one.
    const index = this.dashboardColumn && following && loading === "initial" ? 0 : this.distantPageIndex();
    if (index < 0 || (following && index === this.retained.length - 1)) return false;
    if (index === this.retained.length - 1) this.tailPaused = true;
    this.retained.splice(index, 1)[0].pins--;
    this.publishWindow(this.retained[this.retained.length - 1].page);
    return true;
  }
  private async initialize(): Promise<void> {
    const seq = ++this.sequence, conn = this.conn;
    try {
      const retained = this.snapshot.items.length > 0;
      if (retained) await conn.initial;
      if (!this.current(seq, conn)) return;
      let page = await conn.getInitial();
      if (!this.current(seq, conn)) return;
      let replacement: ArchiveItem | undefined;
      const latest = page;
      if (retained && !this.snapshot.following) {
        // Occurrence IDs and signed cursors belong to the old reader. Match
        // the source position and contents before restoring its pixel offset.
        const anchor = this.snapshot.items.find(item => item.occurrenceId === this.anchorId) ?? this.snapshot.items[0];
        const visited = new Set<string>();
        while (!this.snapshot.following) {
          replacement = page.page.items.find(item => item.sourceStart === anchor.sourceStart
            && item.slot === anchor.slot && item.sourceEnd === anchor.sourceEnd && item.kind === anchor.kind
            && item.timestamp === anchor.timestamp && item.callId === anchor.callId && item.text === anchor.text);
          if (replacement) break;
          const cursor = page.page.olderCursor;
          if (!cursor || visited.has(cursor) || page.page.items.some(item =>
            BigInt(item.sourceStart) < BigInt(anchor.sourceStart)
            || (item.sourceStart === anchor.sourceStart && item.slot <= anchor.slot))) break;
          visited.add(cursor);
          page = await conn.request(cursor);
          if (!this.current(seq, conn)) return;
        }
        if (!replacement) {
          page = latest;
          if (!this.selection) this.update({ following: true, newTail: false });
        }
      }
      if (this.selection) {
        this.report("cursorExpired", conn);
        return;
      }
      if (this.install(page, "initial", false, replacement)) await this.continueWork("initial", seq);
    }
    catch (error) { if (this.current(seq, conn)) this.report(error, conn); }
    finally { if (this.current(seq, conn)) this.update({ loading: null }); }
  }
  private releaseWindow(): void {
    this.undrawn = null;
    for (const entry of this.retained) entry.pins--;
    this.retained = [];
    if (this.partial) this.partial.pins--;
    this.partial = null;
  }
  private install(entry: CachedPage, mode: Direction | "tail", navigate = false, replacement?: ArchiveItem): boolean {
    const direction = mode === "tail" ? "newer" : mode;
    if (entry.owner !== this.conn.key || !sameDescriptor(this.snapshot.descriptor, this.conn.descriptor) || entry.page.readerId !== this.conn.readerId) return false;
    if (!cache.has(entry.key)) entry = admit(entry.key, entry.page, entry.owner);
    const page = entry.page;
    if (this.snapshot.status === "closed" || this.selection) { this.update({ newTail: true }); return false; }
    if (this.snapshot.readerId && this.snapshot.sourceGeneration && page.sourceGeneration && this.snapshot.sourceGeneration !== page.sourceGeneration) { this.report("sourceChanged"); return false; }
    this.beforeMutation?.(replacement?.occurrenceId);
    if (replacement) this.anchorId = replacement.occurrenceId;
    // Initial/target replacement is an explicit move, including a partial
    // page restored by a unique-target search. It still occupies one slot.
    if (direction === "initial") { this.releaseWindow(); this.tailPaused = false; }
    const adding = !!page.scanContinuation || !this.retained.some(old => old.key === entry.key);
    // Tail samples are small, so they are joined: a reply made of tool calls alone, which a
    // conversation does not draw, would otherwise push what was said out of the five pages.
    let append = mode === "tail" && adding && !this.partial && !page.scanContinuation;
    const last = this.retained[this.retained.length - 1];
    if (append && last) {
      const joined = joinTail(last, entry);
      if (joined) {
        this.retained[this.retained.length - 1] = joined;
        this.retryDelay = 1500;
        this.publishWindow(page, true);
        return true;
      }
    }
    if (direction !== "initial" && adding && this.full()) {
      // Automatic polling must not undo an explicit read of older messages.
      if (mode === "tail" && !this.snapshot.following) {
        this.tailPaused = true;
        this.markTail(this.conn, page.items);
        return false;
      }
      append = false;
      const index = this.distantPageIndex(direction, !navigate && !(direction === "newer" && this.snapshot.following));
      if (index < 0) {
        // Keep the signed cursors and visible window for a later retry after
        // the viewport moves. The connection has already drained the job.
        this.update({ notice: "anchorPaused", following: false, newTail: direction === "newer" || this.snapshot.newTail });
        return false;
      }
      this.retained.splice(index, 1)[0].pins--;
      // An earlier page may have been at EOF when sampled. Its signed
      // forward cursor still belongs to that fence, not the discarded end.
      if (direction === "older") this.tailPaused = true;
    }
    if (this.partial) { this.partial.pins--; this.partial = null; }
    if (page.scanContinuation) { this.continuationDirection=direction; entry.pins++; this.partial = entry; }
    else if (direction === "initial" || !this.retained.some((old) => old.key === entry.key)) {
      if (direction === "initial") { entry.pins++; this.retained = [entry]; }
      else if (direction === "older") this.retained.unshift(entry);
      else this.retained.push(entry);
      if (direction !== "initial") entry.pins++;
    }
    if (!page.scanContinuation) this.retryDelay = 1500;
    if (direction === "older" && !navigate && this.retained.length >= ARCHIVE_WORK_PAGE_LIMIT) this.releaseUndrawnPage();
    this.publishWindow(page, append);
    return true;
  }
  private publishWindow(page: TranscriptPage, append = false): void {
    const frozen = this.snapshot.status === "frozen";
    const error = frozen ? this.snapshot.error : null;
    const pages = [...this.retained.map((e) => e.page), ...(this.partial ? [this.partial.page] : [])];
    const items = (append && appendInOrder(this.snapshot.items, page.items)) || this.orderedItems(pages);
    const first = this.retained[0]?.page; const last = this.retained[this.retained.length-1]?.page;
    const reachedStart = first?.reachedStart ?? page.reachedStart;
    const reachedFence = last?.reachedFence ?? page.reachedFence;
    // A contiguous scan can cross both ends without keeping them in the same window.
    if (!page.scanContinuation) {
      const seen = this.undrawn;
      this.undrawn = this.draws && !items.some(this.draws) ? {
        start: reachedStart || !!seen?.start, fence: reachedFence || !!seen?.fence,
        work: !!seen?.work || items.some(isArchiveTool),
      } : null;
    }
    this.update({ readerId: page.readerId, sourceGeneration: page.sourceGeneration || this.snapshot.sourceGeneration, status: frozen ? "frozen" : page.sourceGeneration ? "ready" : "opening", pages, items,
      continuation: page.scanContinuation, olderCursor: first ? first.olderCursor : page.olderCursor, newerCursor: last ? last.newerCursor : page.newerCursor,
      reachedStart, reachedFence, workOnly: !!this.undrawn?.start && this.undrawn.fence && this.undrawn.work,
      notice: page.diagnostics[0]?.reason ?? null, error });
  }
  private orderedItems(pages: TranscriptPage[]): readonly ArchiveItem[] {
    const items = new Map<string, ArchiveItem>();
    const previous = new Map(this.snapshot.items.map(item => [item.occurrenceId, item]));
    for (const p of pages) for (const item of p.items) {
      const old = previous.get(item.occurrenceId);
      // Continuation pages can repeat the same records with fresh JSON objects.
      const unchanged = old && (old === item || (shallow(old.aliases, item.aliases) && shallow(old, { ...item, aliases: old.aliases })));
      items.set(item.occurrenceId, unchanged ? old : item);
    }
    const ordered = [...items.values()].sort((a, b) => { const x = BigInt(a.sourceStart), y = BigInt(b.sourceStart); return x === y ? a.slot-b.slot : x<y ? -1 : 1; });
    const sameWindow = ordered.length === this.snapshot.items.length && ordered.every((item, index) => item === this.snapshot.items[index]);
    return sameWindow ? this.snapshot.items : ordered;
  }
  private async continueWork(direction: Direction, seq: number, navigate = false, valid: () => boolean = () => true): Promise<void> {
    const conn = this.conn;
    while (valid() && this.current(seq, conn) && this.snapshot.continuation && this.visible && !this.selection && !this.snapshot.error?.includes("sourceChanged")) {
      await pause(this.snapshot.notice === "incompleteRecord" ? 1500 : 0);
      if (!valid() || !this.current(seq, conn) || !this.visible) return;
      const next = await conn.request(this.snapshot.continuation);
      if (!valid() || !this.current(seq, conn) || !this.install(next, direction, navigate)) return;
    }
  }
  async load(direction: "older" | "newer", options: LoadOptions = {}): Promise<void> { return this.loadWindow(direction, options); }
  // Only explicit instruction/first/target navigation may replace this consumer's old anchor.
  // Ordinary extension preserves the reading anchor. Tail follow can retire old rows.
  private async loadWindow(direction: "older" | "newer", { navigate = false, fill = false }: LoadOptions, valid: () => boolean = () => true): Promise<void> {
    if (!valid() || this.snapshot.loading || this.selection || this.snapshot.status === "closed" || this.snapshot.error && this.snapshot.error!=="bindingChanged") return;
    if (!this.snapshot.continuation && (direction === "older" ? !this.snapshot.olderCursor : !this.snapshot.newerCursor || this.snapshot.reachedFence)) return;
    const seq = ++this.sequence, conn = this.conn;
    // Filling makes no navigation decision. A scroll during the read still changes follow intent.
    this.update({ loading: direction, following: fill && direction === "older" && this.snapshot.following });
    try {
      if (this.snapshot.continuation) await this.continueWork(direction, seq, navigate, valid);
      else {
        const cursor = direction === "older" ? this.snapshot.olderCursor : this.snapshot.newerCursor;
        if (!cursor || (direction === "newer" && this.snapshot.reachedFence)) return;
        const result = await conn.request(cursor); if (!valid() || !this.current(seq, conn)) return;
        if (this.install(result, direction, navigate)) await this.continueWork(direction, seq, navigate, valid);
      }
    } catch (error) { if (valid() && this.current(seq, conn)) this.report(error, conn); }
    finally { if (this.current(seq, conn)) this.update({ loading: null }); }
  }
  async receiveTail(entry: CachedPage, conn = this.conn, cursor = entry.cursor): Promise<void> {
    if (!this.belongsTo(conn) || entry.owner !== conn.key || cursor !== this.snapshot.newerCursor) return;
    if (this.snapshot.loading || !this.canAppendTail() || !this.visible) { this.update({ newTail: true }); return; }
    const seq = ++this.sequence; this.update({ loading: "newer" });
    try {
      if (!entry.page.items.length && !entry.page.scanContinuation && entry.page.reachedFence) { this.update({newerCursor:entry.page.newerCursor ?? cursor, newTail:!this.snapshot.following && this.snapshot.newTail, notice:null}); return; }
      if (!this.snapshot.following) this.markTail(conn, entry.page.items);
      if (!this.install(entry,"tail")) return; await this.continueWork("newer",seq);
      await this.catchUp(seq, conn);
    } catch (error) { if (this.current(seq, conn)) this.report(error, conn); }
    finally { if (this.current(seq, conn)) this.update({ loading: null }); }
  }
  canFollow(): boolean {
    return this.snapshot.following && !this.selection && !this.pendingBinding;
  }
  // A dashboard column can extend its current window without following
  // the bottom. Never use this to replace a binding, selection or anchor.
  setDashboardColumn(enabled: boolean): void { this.dashboardColumn = enabled; }
  /** What this view draws. Records it leaves out neither announce something new nor use up its pages. */
  setDrawnRows(draws: ((item: ArchiveItem) => boolean) | null): void { this.draws = draws; }
  /** The next page would push one out. */
  full(): boolean {
    const { draws, retained } = this;
    if (retained.length < ARCHIVE_PAGE_LIMIT) return false;
    return !draws || retained.length >= ARCHIVE_WORK_PAGE_LIMIT
      || retained.filter(entry => entry.page.items.some(draws)).length >= ARCHIVE_PAGE_LIMIT;
  }
  canAppendTail(): boolean {
    if (this.canFollow()) return true;
    if (!this.dashboardColumn || this.selection || this.pendingBinding || this.tailPaused) return false;
    const last = this.retained[this.retained.length - 1];
    return !this.full()
      || !!last && last.page.items.length < TAIL_ITEMS && last.bytes < TAIL_BYTES;
  }
  private async catchUp(seq: number, conn: Connection): Promise<void> {
    while (this.current(seq, conn) && !this.snapshot.reachedFence && this.visible && this.canAppendTail()) {
      await pause();
      if (!this.current(seq, conn) || !this.visible || !this.canAppendTail()) return;
      const cursor = this.snapshot.newerCursor;
      if (!cursor) throw new Error("cursorExpired");
      const next = await conn.request(cursor);
      if (!this.current(seq, conn) || !this.canAppendTail() || !this.visible) return;
      if (!next.page.reachedFence && next.page.newerCursor === cursor) throw new Error("cursorExpired");
      if (!this.install(next, "tail")) return;
      await this.continueWork("newer", seq);
    }
    if (this.current(seq, conn) && this.snapshot.following && this.snapshot.reachedFence && this.snapshot.newTail) this.update({ newTail: false });
  }
  resumeFollow(): void {
    if (!this.visible || this.selection || this.pendingBinding || this.snapshot.status === "closed"
        || this.snapshot.loading || (typeof document !== "undefined" && document.hidden)) return;
    if (this.snapshot.error) {
      // Reuse the ordinary visible poll. A hint can wake discovery, but
      // opening the archive still checks the exact mapping and file identity.
      if (this.snapshot.error === "recordMissing" && this.retryDelay > 3000 && this.conn.hasRecordHint()) {
        this.retryDelay = 1500;
        this.reopen(this.snapshot.descriptor, true);
      } else this.scheduleRetry();
      return;
    }
    if (this.snapshot.continuation) {
      this.resumeWork(this.continuationDirection);
    } else if (this.canFollow()) {
      if (this.snapshot.status === "opening" || !this.snapshot.newerCursor) this.report("cursorExpired");
      else if (!this.snapshot.reachedFence) this.resumeWork("newer");
    }
  }
  private resumeWork(direction: Direction): void {
    const seq = ++this.sequence, conn = this.conn;
    this.update({ loading: direction });
    void this.continueWork(direction, seq)
      .then(() => this.catchUp(seq, conn))
      .catch(error => { if (this.current(seq, conn)) this.report(error, conn); })
      .finally(() => { if (this.current(seq, conn)) this.update({ loading: null }); });
  }
  setFollowing(following: boolean): void {
    if (this.pendingBinding) return;
    if (following) this.tailPaused = false;
    this.update({ following, newTail: following ? false : this.snapshot.newTail });
    if (following) this.resumeFollow();
  }
  /** Leaves out rows of its record, so growth alone is not something new to read. */
  skipsRows(): boolean { return this.draws !== null; }
  /** Without `items` nobody has read what was added: say so rather than hide a reply. */
  markTail(conn = this.conn, items?: readonly ArchiveItem[]): void {
    if (this.draws && items && !items.some(this.draws)) return;
    if (this.belongsTo(conn) && !this.snapshot.newTail) this.update({ newTail: true });
  }
  setSelection(selected: boolean): void {
    if (this.selection === selected) return;
    this.selection = selected;
    if (!selected) this.resumeFollow();
  }
  setVisible(visible: boolean): void {
    if (visible && !this.visible && this.snapshot.error === "recordMissing") this.retryDelay = 1500;
    this.visible = visible;
    this.conn.visibilityChanged();
    if (visible) this.resumeFollow();
    else this.cancelRetry();
  }
  bind(descriptor: TranscriptDescriptor): void {
    const previous = this.snapshot.descriptor;
    if (sameDescriptor(previous, descriptor)) {
      if (this.pendingBinding) {
        this.pendingBinding = null;
        this.update({ status: this.snapshot.readerId ? "ready" : "opening", error: null });
        this.resumeFollow();
      }
      return;
    }
    if (previous.ptySessionId !== descriptor.ptySessionId || previous.tabId !== descriptor.tabId || this.canFollow()) {
      this.reopen(descriptor);
    } else {
      this.pendingBinding = descriptor;
      this.freeze();
    }
  }
  freeze(reason = "bindingChanged"): void {
    this.cancelRetry();
    this.bindingSequence++; this.sequence++; this.searchSequence++;
    this.update({ status: "frozen", following: reason !== "bindingChanged" && this.snapshot.following, error: reason, loading: null });
    this.scheduleRetry();
  }
  private cancelRetry(): void {
    clearTimeout(this.retry);
    this.retry = undefined;
  }
  private mayRetry(): boolean {
    return !this.selection && !this.pendingBinding && this.snapshot.error !== "ambiguousSource"
      && canRetryHistoryRead(this.snapshot);
  }
  private scheduleRetry(): void {
    if (this.retry !== undefined || !this.visible || !this.mayRetry() || !this.snapshot.error
        || this.snapshot.status === "closed" || (typeof document !== "undefined" && document.hidden)) return;
    const limit = this.snapshot.error !== "recordMissing" ? 5000 : this.conn.locatingRecord ? 30_000 : 3000;
    const delay = Math.min(this.retryDelay, limit);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (!this.visible || !this.mayRetry() || !this.snapshot.error || (typeof document !== "undefined" && document.hidden)) return;
      this.retryDelay = Math.min(limit, delay * 2);
      this.reopen(this.snapshot.descriptor, true);
    }, delay);
  }
  recoverStalled(conn: Connection): void {
    if (!this.belongsTo(conn) || this.pendingBinding) return;
    this.report("cursorExpired", conn);
  }
  report(error: unknown, conn = this.conn): void {
    if (!this.belongsTo(conn) || this.pendingBinding) return;
    if (error instanceof TailCacheFull && this.dashboardColumn && !this.snapshot.following) {
      this.tailPaused = true;
      this.markTail(conn);
      return;
    }
    const code = errorCode(error);
    if (code === "readerBusy" && this.snapshot.readerId && !this.snapshot.continuation) {
      this.update({ loading: null, notice: code });
      return;
    }
    this.bindingSequence++; this.sequence++; this.searchSequence++;
    this.update({ status: this.snapshot.items.length ? "frozen" : "error", error: code,
      notice: code === "readerBusy" ? code : null, loading: null });
    this.scheduleRetry();
  }
  reopen(descriptor = this.pendingBinding ?? this.snapshot.descriptor, retry = false): void {
    if (this.snapshot.status === "closed") return;
    const keep = sameDescriptor(this.snapshot.descriptor, descriptor) && this.snapshot.items.length > 0;
    if (!keep) this.selection = false;
    this.cancelRetry();
    if (!retry) this.retryDelay = 1500;
    this.pendingBinding = null;
    this.bindingSequence++; this.searchSequence++; this.sequence++;
    if (retry) this.conn.invalidate();
    this.conn.detach(this); this.beforeMutation?.(); this.releaseWindow();
    if (!keep || !retry) this.anchorId = null;
    this.snapshot = { ...this.snapshot, descriptor, readerId: null,
      ...(keep ? {} : { sourceGeneration: null, items: [], pages: [], error: null }),
      retrying: retry && !keep ? this.snapshot.error : null,
      ...(!keep || !retry ? { following: true, newTail: false } : {}),
      notice: null, status:"opening", loading:"initial",
      reachedFence: false, reachedStart: false, workOnly: false, continuation:null, olderCursor:null, newerCursor:null };
    this.conn = connection(descriptor, retry); this.conn.consumers.add(this); this.conn.visibilityChanged(); this.update({}); void this.initialize();
  }
  async latest(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || this.snapshot.loading || this.selection) return;
    if (this.snapshot.status === "frozen" || this.snapshot.status === "error") {
      this.reopen();
      return;
    }
    if (this.snapshot.status !== "ready") return;
    const valid = () => !signal?.aborted;
    const seq=++this.sequence, conn=this.conn; this.update({loading:"initial",following:true,newTail:false});
    try {
      const after = conn.tailCursor ?? this.snapshot.newerCursor;
      if (after) {
        const sampled=await conn.request(after,true);
        if (!valid() || !this.current(seq, conn)) return;
        if (!this.snapshot.reachedFence) {
          const cached = conn.unchangedEnd(sampled.page);
          if (cached) { this.install(cached, "initial"); return; }
        }
        if (sampled.page.scanContinuation && this.install(sampled,"newer")) await this.continueWork("newer",seq,false,valid);
      }
      if (!valid() || !this.current(seq, conn) || !conn.latestCursor) return;
      const page=await conn.request(conn.latestCursor); if (!valid() || !this.current(seq, conn)) return;
      if (this.install(page,"initial")) await this.continueWork("initial",seq,false,valid);
    } catch(error) { if (valid() && this.current(seq, conn)) this.report(error, conn); }
    finally { if (this.current(seq, conn)) this.update({loading:null}); }
  }
  /** The gallery shares this lease, but never installs a page into the reading
   * window until the user chooses a message. Retain only image ids and cursors. */
  async imagePage(older: string | null, signal: AbortSignal): Promise<{ page: TranscriptPage; cursor: string }> {
    const conn = this.conn;
    const cursor = older ?? conn.latestCursor;
    if (!cursor || signal.aborted) throw new Error("cursorExpired");
    const current = !older && this.snapshot.pages.length === 1 ? this.snapshot.pages[0] : null;
    const page = current?.reachedFence && current.latestCursor === cursor && !current.scanContinuation
      ? current : (await conn.request(cursor)).page;
    if (signal.aborted || !this.belongsTo(conn) || page.sourceGeneration !== this.snapshot.sourceGeneration) {
      throw new Error("cursorExpired");
    }
    return { page, cursor };
  }

  async showImageMessage(occurrenceId: string, cursor: string, signal: AbortSignal): Promise<ArchiveItem | null> {
    const match = (item: ArchiveItem) => item.kind === "user" && item.occurrenceId === occurrenceId;
    if (this.selection || signal.aborted || this.snapshot.status !== "ready") return null;
    const present = this.snapshot.items.find(match);
    if (present) return present;
    // Revisit the exact signed page, even after the ordinary cache evicted it.
    const conn = this.conn, binding = this.bindingSequence;
    const entry = await conn.request(cursor);
    if (!this.belongsTo(conn) || binding !== this.bindingSequence || signal.aborted || this.selection
      || !entry.page.items.some(match) || entry.page.sourceGeneration !== this.snapshot.sourceGeneration) return null;
    this.sequence++;
    this.update({ following: false, loading: null });
    return this.install(entry, "initial") ? this.snapshot.items.find(match) ?? null : null;
  }

  async readImage(itemId: string, signal: AbortSignal): Promise<ArrayBuffer> {
    const conn = this.conn;
    const bytes = await conn.image(itemId, signal);
    if (!this.belongsTo(conn) || signal.aborted) throw new Error("cursorExpired");
    return bytes;
  }
  async readBody(item: ArchiveItem, cursor: string | null, signal?: AbortSignal): Promise<TranscriptBodyPage> {
    if (!item.bodyRef) throw new Error("recordMissing");
    const conn = this.conn, binding = this.bindingSequence;
    const valid=()=>binding===this.bindingSequence && this.belongsTo(conn);
    try { const page = await conn.body(item.bodyRef, cursor, signal); if (!valid()) throw new Error("cursorExpired"); return page; }
    catch (error) { if (valid() && !signal?.aborted && ["sourceChanged","identityMismatch"].includes(errorCode(error))) this.report(error, conn); throw error; }
  }
  cancelSearch(): void { this.searchSequence++; this.update({ notice:null }); }
  /** Legacy aliases need a unique occurrence across the complete snapshot.
   * Keep at most one matching page pinned while scanning; restore it only when
   * uniqueness is proven. Labels deliberately choose the latest occurrence. */
  async find(predicate: (item: ArchiveItem) => boolean, options: { unique?: boolean; fromLatest?: boolean; signal?: AbortSignal } = {}): Promise<ArchiveItem | null> {
    const search = ++this.searchSequence, conn = this.conn;
    const valid = () => !options.signal?.aborted && search === this.searchSequence && this.belongsTo(conn);
    const cancelled = () => { if (search === this.searchSequence && this.belongsTo(conn)) this.update({ notice: null }); };
    options.signal?.addEventListener("abort", cancelled, { once: true });
    let found: ArchiveItem | null = null;
    let foundPage: CachedPage | null = null;
    try {
      if (!valid()) return null;
      if (options.fromLatest && this.snapshot.status === "ready") await this.latest(options.signal);
      if (!valid()) return null;
      this.setFollowing(false);
      while (valid() && this.getSnapshot().status !== "closed" && this.visible) {
        if (this.selection) { this.update({notice:"selectionPaused"}); return null; }
        if (this.snapshot.loading) { await pause(10); continue; }
        const matches = this.snapshot.items.filter(predicate);
        for (const match of [...matches].reverse()) {
          if (!options.unique) { this.update({notice:null}); return match; }
          if (found && found.occurrenceId !== match.occurrenceId) { this.update({notice:"ambiguousTarget"}); return null; }
          if (!found) {
            found = match;
            foundPage = this.retained.find((e) => e.page.items.some((i) => i.occurrenceId === match.occurrenceId)) ?? this.partial;
            if (foundPage) foundPage.pins++;
          }
        }
        if (this.snapshot.reachedStart) {
          if (found && foundPage) { this.install(foundPage,"initial"); this.update({notice:null}); return found; }
          this.update({notice:"targetMissing"}); return null;
        }
        if (!this.snapshot.olderCursor || this.snapshot.status === "frozen" || this.snapshot.error) { this.update({notice:"targetMissing"}); return null; }
        const cursor = this.snapshot.olderCursor;
        this.update({notice:"searching"}); await this.loadWindow("older",{ navigate: true },valid); if (!valid()) return null; await pause();
        if (!valid()) return null;
        if (this.snapshot.error || cursor === this.snapshot.olderCursor && !this.snapshot.reachedStart) { this.update({notice:this.snapshot.notice === "readerBusy" ? "readerBusy" : "searchPaused"}); return null; }
      }
      return null;
    } finally { options.signal?.removeEventListener("abort", cancelled); if (foundPage) foundPage.pins--; }
  }
  async first(): Promise<boolean> {
    if (this.snapshot.loading || this.snapshot.status !== "ready" || this.selection || !this.visible) return false;
    const search = ++this.searchSequence, conn = this.conn;
    this.setFollowing(false);
    if (this.snapshot.reachedStart) return true;
    const cursor = conn.startCursor;
    if (!cursor) { this.report("cursorExpired", conn); return false; }

    // Keep the old viewport until the signed replacement page is complete.
    const seq = ++this.sequence;
    const valid = () => search === this.searchSequence && this.current(seq, conn) && this.visible && !this.selection;
    this.update({ loading: "initial" });
    try {
      const entry = await conn.request(cursor);
      if (!valid() || !entry.page.reachedStart) return false;
      return this.install(entry, "initial");
    } catch (error) {
      if (valid()) this.report(error, conn);
      return false;
    } finally {
      if (this.current(seq, conn)) this.update({ loading: null });
    }
  }
  dispose(): void {
    if (this.snapshot.status === "closed") return;
    this.cancelRetry();
    activeReaders.delete(this); this.bindingSequence++; this.sequence++; this.searchSequence++; this.conn.detach(this); this.releaseWindow(); this.snapshot = {...this.snapshot,status:"closed",items:[],pages:[]}; this.listeners.clear(); this.beforeMutation=null;
  }
}
export function archiveCacheStats(): { bytes: number; pages: number; connections: number } { return {bytes:cacheBytes,pages:cache.size,connections:connections.size}; }
export { sameDescriptor };
