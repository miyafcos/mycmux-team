import { useCallback, useEffect, useRef, useState } from "react";
import { Images, X } from "lucide-react";
import { OverlayShell } from "../common/OverlayShell";
import { ImageViewer, RecordedThumbnail } from "./AttachmentImages";
import type { RecordedImage } from "../../lib/attachmentPreviews";
import type { ArchiveItem } from "../../lib/livebrief";
import type { TranscriptHistoryReader } from "../../stores/transcriptHistoryStore";

type Entry = RecordedImage & { timestamp: number | null };

export function ConversationGallery({ reader, onClose, onJump }: {
  reader: TranscriptHistoryReader;
  onClose: () => void;
  onJump: (item: ArchiveItem) => void;
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [viewer, setViewer] = useState<number | null>(null);
  const [more, setMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const cursor = useRef<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    if (request.current) return;
    const abort = request.current = new AbortController();
    setLoading(true);
    setError("");
    try {
      const { page, cursor: pageCursor } = await reader.imagePage(cursor.current, abort.signal);
      if (abort.signal.aborted) return;
      const next = [...page.items].reverse().flatMap(item => item.kind === "user"
        ? item.images?.map(image => ({ reader, image, occurrenceId: item.occurrenceId, pageCursor, timestamp: item.timestamp })) ?? [] : []);
      setEntries(old => {
        const ids = new Set(old.map(entry => entry.image.id));
        return [...old, ...next.filter(entry => !ids.has(entry.image.id))];
      });
      setMore(!page.reachedStart && !!page.olderCursor && page.olderCursor !== cursor.current);
      cursor.current = page.olderCursor;
    } catch {
      if (!abort.signal.aborted) setError("画像一覧を読み込めませんでした");
    } finally {
      if (request.current === abort) { request.current = null; setLoading(false); }
    }
  }, [reader]);
  useEffect(() => {
    void load();
    return () => { request.current?.abort(); request.current = null; };
  }, [load]);
  const jump = async (entry: RecordedImage) => {
    request.current?.abort();
    const abort = request.current = new AbortController();
    const item = await reader.showImageMessage(entry.occurrenceId, entry.pageCursor!, abort.signal).catch(() => null);
    if (abort.signal.aborted) return;
    request.current = null;
    if (item) onJump(item);
    else {
      setViewer(null);
      setLoading(false);
      setError("この発言へ移動できませんでした");
    }
  };
  return <>
    <OverlayShell open size="dialog" layer="top" ariaLabel="画像一覧" onClose={onClose}>
      <div className="cmux-image-panel">
        <div className="cmux-image-toolbar">
          <Images aria-hidden="true" /><strong>画像</strong>
          <span>新しい順</span>
          <button type="button" aria-label="画像一覧を閉じる" title="閉じる（Esc）" onClick={onClose}><X aria-hidden="true" /></button>
        </div>
        <div className="cmux-image-gallery" onScroll={e => {
          const node = e.currentTarget;
          if (more && !loading && !error && node.scrollTop > 0 && node.scrollTop + node.clientHeight * 1.25 >= node.scrollHeight) void load();
        }}>
          <div className="cmux-image-grid">
            {entries.map((entry, index) => <div key={entry.image.id}>
              <RecordedThumbnail source={entry} index={index} open={() => setViewer(index)} />
              {entry.timestamp !== null && <time>{new Date(entry.timestamp).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</time>}
            </div>)}
          </div>
          <div className="cmux-image-end">
            {loading ? <span role="status">読み込み中…</span>
              : error ? <span role="status">{error}</span>
              : !entries.length && <span>{more ? "この範囲に画像はありません" : "送った画像はありません"}</span>}
            {more && !loading && <button type="button" aria-label="前の画像を読み込む" onClick={() => void load()}>{error ? "もう一度読む" : "さらに読み込む"}</button>}
          </div>
        </div>
      </div>
    </OverlayShell>
    {viewer !== null && <ImageViewer sources={entries} start={viewer} onClose={() => setViewer(null)} onJump={entry => void jump(entry)} />}
  </>;
}
