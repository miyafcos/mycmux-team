import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ArchiveItem } from "../../lib/livebrief";
import type { HistoryState, TranscriptHistoryReader } from "../../stores/transcriptHistoryStore";

// Each column has one body read in flight. The backend splits at UTF-8
// boundaries, so even a 96 KiB reply can require a short fourth page.
const REPLY_BYTES = 96 * 1024;
const CACHE_BYTES = 768 * 1024;
const CACHE_ENTRIES = 64;
const encoder = new TextEncoder();

export type ReplyBody = { status: "ready"; text: string } | { status: "failed" | "limited" | "loading" | "preview" };
const preview: ReplyBody = { status: "preview" };
const loading: ReplyBody = { status: "loading" };
type Cache = ReadonlyMap<string, { ref: string | null; body: ReplyBody }>;
const empty: Cache = new Map();

async function readReply(reader: TranscriptHistoryReader, item: ArchiveItem, signal: AbortSignal): Promise<ReplyBody> {
  const parts: string[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null, bytes = 0;
  do {
    const page = await reader.readBody(item, cursor, signal);
    if (signal.aborted || page.sourceText || !page.text || (page.cursor && seen.has(page.cursor))) {
      return { status: "failed" };
    }
    cursor = page.cursor;
    bytes += encoder.encode(page.text).length;
    if (bytes > REPLY_BYTES || (cursor && bytes === REPLY_BYTES)) return { status: "limited" };
    if (cursor) seen.add(cursor);
    parts.push(page.text);
  } while (cursor);
  const text = parts.join("");
  return text.startsWith(item.text) ? { status: "ready", text } : { status: "failed" };
}

function cached(cache: Cache, item: ArchiveItem) {
  const entry = cache.get(item.occurrenceId);
  return entry?.ref === item.bodyRef ? entry.body : undefined;
}

function remember(cache: Cache, item: ArchiveItem, body: ReplyBody, visible: readonly ArchiveItem[]): Cache {
  const next = new Map(cache);
  next.delete(item.occurrenceId);
  next.set(item.occurrenceId, { ref: item.bodyRef, body });
  const size = (reply: ReplyBody) => reply.status === "ready" ? reply.text.length * 2 : 0;
  let bytes = 0;
  for (const entry of next.values()) bytes += size(entry.body);
  // Never collapse a reply being read to make room for another one.
  for (const [id, entry] of next) {
    if (bytes <= CACHE_BYTES && next.size <= CACHE_ENTRIES) break;
    if (visible.some(row => row.occurrenceId === id)) continue;
    bytes -= size(entry.body);
    next.delete(id);
  }
  if (bytes > CACHE_BYTES) next.set(item.occurrenceId, { ref: item.bodyRef, body: { status: "limited" } });
  return next;
}

interface Options {
  reader: TranscriptHistoryReader;
  state: HistoryState;
  log: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  selected: boolean;
  items: readonly ArchiveItem[];
  start: number;
  end: number;
  capture: () => void;
  syncSelection: () => boolean;
}

export function useArchiveReplyBodies({ reader, state, log, enabled, selected, items, start, end, capture, syncSelection }: Options) {
  // A tail append updates the window, not the identity of the active read.
  const scope = useMemo(() => ({}), [reader, state.readerId, state.sourceGeneration, state.descriptor]);
  const [saved, setSaved] = useState({ scope, cache: empty });
  const cache = saved.scope === scope ? saved.cache : empty;
  const [visible, setVisible] = useState<ArchiveItem[]>([]);
  // During observer replacement the read queue must wait for fresh entries.
  // Eviction, however, still needs the last confirmed rows until then.
  const lastVisible = useRef<readonly ArchiveItem[]>([]);
  const [request, setRequest] = useState<{ scope: object; item: ArchiveItem; result?: ReplyBody } | null>(null);
  const [hidden, setHidden] = useState(false);
  const active = enabled && !hidden;
  const current = active && request?.scope === scope && items.includes(request.item) ? request.item : null;

  useLayoutEffect(() => {
    if (!enabled) return;
    const changed = () => setHidden(document.hidden);
    changed();
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, [enabled]);

  useLayoutEffect(() => {
    const node = log.current;
    if (!active || !node || typeof IntersectionObserver === "undefined") {
      lastVisible.current = [];
      return;
    }
    const candidates = new Map<string, ArchiveItem>();
    // Selection can retain the previous mount window while the reader rebinds.
    for (let i = start; i < Math.min(end, items.length); i++) {
      const item = items[i];
      if (item.kind === "assistant" && item.bodyRef) candidates.set(item.occurrenceId, item);
    }
    lastVisible.current = lastVisible.current.filter(item => candidates.get(item.occurrenceId) === item);
    if (!candidates.size) return;
    let disposed = false;
    const onScreen = new Set<ArchiveItem>();
    const observer = new IntersectionObserver(entries => {
      if (disposed) return;
      for (const entry of entries) {
        const item = candidates.get((entry.target as HTMLElement).dataset.archiveRow!);
        if (!item) continue;
        if (entry.isIntersecting && entry.intersectionRatio > 0) onScreen.add(item);
        else onScreen.delete(item);
      }
      const rows = [...onScreen];
      lastVisible.current = rows;
      setVisible(rows);
    }, { root: node, threshold: [0, Number.EPSILON] });
    for (const row of node.querySelectorAll<HTMLElement>("[data-archive-row]")) {
      if (candidates.has(row.dataset.archiveRow!)) observer.observe(row);
    }
    return () => { disposed = true; observer.disconnect(); setVisible([]); };
  }, [active, scope, log, items, start, end]);

  useEffect(() => {
    if (!active || current || selected || document.hidden) return;
    if (cache.size >= CACHE_ENTRIES && [...cache.keys()].every(id => visible.some(item => item.occurrenceId === id))) return;
    const next = visible.find(item => items.includes(item) && !cached(cache, item));
    if (next) setRequest({ scope, item: next });
  }, [active, current, selected, visible, cache, items, scope]);

  useLayoutEffect(() => {
    if (!current) { setRequest(null); return; }
    const controller = new AbortController();
    const finish = (result: ReplyBody) => {
      if (!controller.signal.aborted) setRequest({ scope, item: current, result });
    };
    void readReply(reader, current, controller.signal).then(finish, () => finish({ status: "failed" }));
    return () => controller.abort();
  }, [reader, current, scope]);

  useLayoutEffect(() => {
    if (!current || !request?.result || selected || syncSelection()) return;
    capture();
    setSaved({ scope, cache: remember(cache, current, request.result, lastVisible.current) });
    setRequest(null);
  }, [scope, current, request, selected, syncSelection, capture, cache]);

  const retry = useCallback((item: ArchiveItem) => setRequest({ scope, item }), [scope]);
  const bodyFor = useCallback((item: ArchiveItem) => current === item ? loading : cached(cache, item) ?? preview, [current, cache]);
  return { bodyFor, retry, busy: !active || !!current };
}
