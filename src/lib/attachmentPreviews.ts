import type { ArchiveImage } from "./livebrief";
import type { TranscriptHistoryReader } from "../stores/transcriptHistoryStore";

export type RecordedImage = {
  image: ArchiveImage;
  reader: TranscriptHistoryReader;
  occurrenceId: string;
  pageCursor?: string;
};
export type ImageSource = File | RecordedImage;

// A portal and a transcript may show the same thumbnail. Cache only small
// raster blobs, never URLs or full-size archive payloads.
const thumbnails = new Map<string, Blob>();
const MAX_THUMBS = 32;
const THUMB_EDGE = 256;
const handoffs = new Map<string, WeakRef<File>>();
export function handoffImagePreviews(images: readonly ArchiveImage[], files: readonly File[]): void {
  for (const [i, image] of images.entries()) {
    const file = files[image.index ?? i];
    if (!file) continue;
    handoffs.set(image.id, new WeakRef(file));
    if (handoffs.size > 4) handoffs.delete(handoffs.keys().next().value!);
  }
}
export function previewWhileLoading(id: string): Blob | undefined {
  return thumbnails.get(id) ?? handoffs.get(id)?.deref();
}

// Limit simultaneous native reads and full-resolution decodes across columns.
// Cancelled offscreen work exits before IPC, including while waiting in line.
let active = 0;
const waiting: Array<() => void> = [];
async function limited<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw new Error("cancelled");
  if (active < 2) active++;
  else {
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        const index = waiting.indexOf(resume);
        if (index >= 0) waiting.splice(index, 1);
        reject(new Error("cancelled"));
      };
      const resume = () => { signal.removeEventListener("abort", cancel); resolve(); };
      waiting.push(resume);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }
  try {
    if (signal.aborted) throw new Error("cancelled");
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

export async function originalImage(source: ImageSource, signal: AbortSignal): Promise<Blob> {
  if (source instanceof File) return source;
  const bytes = await source.reader.readImage(source.image.id, signal);
  if (!bytes.byteLength || bytes.byteLength > 10 * 1024 * 1024) throw new Error("invalidImage");
  return new Blob([bytes], { type: source.image.mime });
}

function png(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new Error("invalidImage"));
  }, "image/png"));
}

export function thumbnail(source: RecordedImage, signal: AbortSignal): Promise<Blob> {
  const id = source.image.id;
  return limited(signal, async () => {
    const cached = thumbnails.get(id);
    if (cached) {
      thumbnails.delete(id);
      thumbnails.set(id, cached);
      return cached;
    }
    const original = await originalImage(source, signal);
    const bitmap = await createImageBitmap(original);
    try {
      if (signal.aborted) throw new Error("cancelled");
      const scale = Math.min(1, THUMB_EDGE / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("invalidImage");
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await png(canvas);
      if (!signal.aborted) {
        thumbnails.set(id, blob);
        handoffs.delete(id);
        if (thumbnails.size > MAX_THUMBS) thumbnails.delete(thumbnails.keys().next().value!);
      }
      return blob;
    } finally { bitmap.close(); }
  });
}

export async function copyDisplayedImage(image: HTMLImageElement): Promise<void> {
  if (!image.naturalWidth || !image.naturalHeight) throw new Error("invalidImage");
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("invalidImage");
  context.drawImage(image, 0, 0);
  // Start the write during the user's click, even when PNG encoding is async.
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png(canvas) })]);
}
