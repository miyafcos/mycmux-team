import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Copy, Image as ImageIcon, Locate, Maximize, X } from "lucide-react";
import { OverlayShell } from "../common/OverlayShell";
import { copyDisplayedImage, originalImage, previewWhileLoading, thumbnail, type ImageSource, type RecordedImage } from "../../lib/attachmentPreviews";
import type { DashboardOptimisticMessage } from "../../stores/composerStore";
import "./AttachmentImages.css";

function useObjectUrl(blob: Blob | undefined): string | undefined {
  const [current, setCurrent] = useState<{ blob: Blob; url: string }>();
  useLayoutEffect(() => {
    if (!blob) { setCurrent(undefined); return; }
    const url = URL.createObjectURL(blob);
    setCurrent({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return current && current.blob === blob ? current.url : undefined;
}

export function ImageViewer({ sources, start, onClose, onJump }: {
  sources: readonly ImageSource[];
  start: number;
  onClose: () => void;
  onJump?: (source: RecordedImage) => void;
}) {
  const [index, setIndex] = useState(start);
  const [actual, setActual] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [failure, setFailure] = useState(false);
  const [notice, setNotice] = useState("");
  const [image, setImage] = useState<{ source: ImageSource; blob: Blob }>();
  const img = useRef<HTMLImageElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const source = sources[index];
  const url = useObjectUrl(image?.source === source ? image?.blob : undefined);
  const move = useCallback((delta: number) => {
    setIndex(i => Math.max(0, Math.min(i + delta, sources.length - 1)));
  }, [sources.length]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      event.stopPropagation();
      move(event.key === "ArrowLeft" ? -1 : 1);
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [move]);
  useLayoutEffect(() => {
    const abort = new AbortController();
    setImage(undefined);
    setLoaded(false);
    setFailure(false);
    setNotice("");
    setActual(false);
    void originalImage(source, abort.signal).then(blob => {
      if (!abort.signal.aborted) setImage({ source, blob });
    }).catch(() => { if (!abort.signal.aborted) setFailure(true); });
    return () => abort.abort();
  }, [source]);
  useLayoutEffect(() => {
    const node = frame.current;
    if (!node) return;
    node.scrollLeft = (node.scrollWidth - node.clientWidth) / 2;
    node.scrollTop = (node.scrollHeight - node.clientHeight) / 2;
  }, [actual, loaded]);
  const copy = async () => {
    const node = img.current;
    if (!node) return;
    try {
      await copyDisplayedImage(node);
      if (node === img.current) setNotice("コピーしました");
    } catch {
      if (node === img.current) setNotice("コピーできませんでした");
    }
  };
  const zoomLabel = actual ? "画面に合わせる" : "等倍";
  return <OverlayShell open size="full" layer="top" ariaLabel="画像の拡大表示" onClose={onClose}>
    <div className="cmux-image-panel">
      <div className="cmux-image-toolbar">
        <strong aria-live="polite">画像 {index + 1} / {sources.length}</strong>
        <button type="button" aria-label={zoomLabel} disabled={!loaded} onClick={() => setActual(!actual)}>
          <Maximize aria-hidden="true" />{zoomLabel}
        </button>
        <button type="button" aria-label="画像をコピー" disabled={!loaded} onClick={() => void copy()}>
          <Copy aria-hidden="true" />コピー
        </button>
        {onJump && !(source instanceof File) && <button type="button" aria-label="この発言へ移動" onClick={() => onJump(source)}>
          <Locate aria-hidden="true" />この発言へ移動
        </button>}
        <button type="button" aria-label="画像を閉じる" title="閉じる（Esc）" onClick={onClose}><X aria-hidden="true" /></button>
      </div>
      <div className="cmux-image-stage">
        {sources.length > 1 && <button type="button" aria-label="前の画像" title="前の画像（←）" disabled={!index} onClick={() => move(-1)}><ChevronLeft aria-hidden="true" /></button>}
        <div className="cmux-image-frame" ref={frame} data-actual={actual} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
          {failure ? <span role="status">画像を表示できません</span>
            : url ? <img key={url} ref={img} src={url} alt={`画像${index + 1}`} onLoad={event => {
                const node = event.currentTarget;
                if (node.naturalHeight) node.style.setProperty("--image-ratio", String(node.naturalWidth / node.naturalHeight));
                setLoaded(true);
              }} onError={() => setFailure(true)} />
              : <span role="status">読み込み中…</span>}
        </div>
        {sources.length > 1 && <button type="button" aria-label="次の画像" title="次の画像（→）" disabled={index === sources.length - 1} onClick={() => move(1)}><ChevronRight aria-hidden="true" /></button>}
        {notice && <span className="cmux-image-notice" role="status">{notice}</span>}
      </div>
    </div>
  </OverlayShell>;
}

function LocalThumbnail({ file, index, open }: { file: File; index: number; open: () => void }) {
  const url = useObjectUrl(file);
  return <button type="button" className="cmux-image-thumb" aria-label={`画像${index + 1}を拡大`} title="画像を拡大" onClick={open}>
    <img src={url} alt={file.name} loading="lazy" />
  </button>;
}

export function LocalImages({ files, remove, disabled }: {
  files: readonly File[]; remove?: (index: number) => void; disabled?: boolean;
}) {
  const [start, setStart] = useState<number | null>(null);
  return <>
    <div className={remove ? "cmux-dashboard-reply-images" : "cmux-image-strip"} aria-label="添付画像">
      {files.map((file, index) => <div key={index} className={remove ? "cmux-dashboard-reply-image" : "cmux-image-cell"}>
        <LocalThumbnail file={file} index={index} open={() => setStart(index)} />
        {remove && <button type="button" disabled={disabled} aria-label={`画像${index + 1}を外す`} title="画像を外す" onClick={() => remove(index)}><X aria-hidden="true" /></button>}
      </div>)}
    </div>
    {start !== null && files[start] && <ImageViewer sources={files} start={start} onClose={() => setStart(null)} />}
  </>;
}

export function OptimisticContent({ message }: { message: DashboardOptimisticMessage }) {
  const { images, text } = message;
  // withReplyImages appends exactly one saved path per file. Keep the prepared
  // text intact in the store for retry and echo matching.
  const count = images?.length ?? message.releasedImageCount ?? 0;
  const caption = count ? text.split("\n").slice(0, -count).join("\n") : text;
  return <>
    {caption && <div className="cmux-dashboard-msg-plain">{caption}</div>}
    {!!images?.length && <LocalImages files={images} />}
    {!!message.releasedImageCount && <span>添付画像（{message.releasedImageCount}枚）</span>}
  </>;
}

export function RecordedThumbnail({ source, index, open, onFailure }: {
  source: RecordedImage;
  index: number;
  open: () => void;
  onFailure?: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [blob, setBlob] = useState<Blob>();
  const [failed, setFailed] = useState(false);
  const url = useObjectUrl(blob);
  const id = source.image.id;
  useEffect(() => {
    const node = button.current;
    if (!node) return;
    // The parent acknowledges the receipt in a layout effect. Reuse its
    // already-visible files before the first observer callback, without a read.
    const previous = previewWhileLoading(id);
    if (previous instanceof File) setBlob(previous);
    let active: AbortController | undefined;
    const show = (visible: boolean) => {
      if (!visible) {
        active?.abort();
        active = undefined;
        setBlob(undefined);
        return;
      }
      if (active) return;
      const abort = active = new AbortController();
      const interim = previewWhileLoading(id);
      if (interim) setBlob(interim);
      void thumbnail(source, abort.signal).then(result => {
        if (!abort.signal.aborted) setBlob(result);
      }).catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    };
    const observer = typeof IntersectionObserver === "undefined" ? null
      : new IntersectionObserver(entries => show(entries.some(entry => entry.isIntersecting)));
    if (observer) observer.observe(node);
    else show(true);
    return () => { observer?.disconnect(); active?.abort(); };
  }, [source, id, failed]);
  useEffect(() => {
    if (!failed) return;
    setBlob(undefined);
    onFailure?.();
  }, [failed, onFailure]);
  if (failed) return <div className="cmux-image-unavailable"><span>添付資料</span>添付資料（会話記録）</div>;
  return <button type="button" ref={button} className="cmux-image-thumb" aria-label={`画像${index + 1}を拡大`} title="画像を拡大" onClick={open}>
    {url ? <img src={url} loading="lazy" alt={`添付画像${index + 1}`} onError={() => setFailed(true)} /> : <ImageIcon aria-hidden="true" />}
  </button>;
}
