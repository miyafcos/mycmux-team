import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { IMAGE_PATH_LINE } from "../../lib/composerMessageMatch";
import { normalizeDroppedPath } from "../../lib/droppedPath";
import { isDirectory } from "../../lib/ipc";
import { TerminalDeadlineError, withTerminalDeadline } from "../../lib/terminalDeadline";
import { readImageDataUrl } from "../feedback/feedbackImages";

export const REPLY_IMAGE_LIMIT = 4;
export const REPLY_IMAGE_DROP = "cmux-dashboard-image-drop";
const SAVE_TIMEOUT_MS = 30_000;
const maxBytes = 10 * 1024 * 1024;
const types = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"],
  ["webp", "image/webp"], ["gif", "image/gif"],
]);
export const replyImageAccept = [...new Set(types.values())].join(",");
const invalid = "PNG、JPEG、WebP、GIF の画像を選んでください。";
const tooLarge = "画像は1枚10 MBまでです。";

export function checkReplyImages(files: readonly File[], current: number): void {
  if (current + files.length > REPLY_IMAGE_LIMIT) throw new Error("画像は4枚まで添付できます。");
  for (const file of files) {
    if (!file.size || ![...types.values()].includes(file.type)) throw new Error(invalid);
    if (file.size > maxBytes) throw new Error(tooLarge);
  }
}

// WebView2 delivers native file drops to Tauri instead of the DOM drop listener.
export function routeReplyImageDrop(paths: readonly string[], target: Element | null): boolean {
  const composer = target?.closest("[data-dashboard-image-drop]");
  if (!composer || !paths.length) return false;
  composer.dispatchEvent(new CustomEvent(REPLY_IMAGE_DROP, { detail: paths }));
  return true;
}

function imageType(path: string): string | undefined {
  return types.get(/\.([^.\\/]+)$/.exec(path)?.[1].toLowerCase() ?? "");
}

export async function droppedReplyPaths(paths: readonly string[]): Promise<string | null> {
  if (!paths.length || paths.some(path => !path || /[\x00-\x1f]/.test(path))) throw new Error("パスを確認できませんでした。");
  const quotePaths = () => paths.map(path => JSON.stringify(normalizeDroppedPath(path))).join(" ");
  if (!paths.every(imageType)) return quotePaths();
  // Inspect only image candidates. A mixed drop inserts every path in its original order.
  for (const path of paths) {
    if (await isDirectory(path)) return quotePaths();
  }
  return null;
}

export async function clipboardReplyImages(): Promise<File[]> {
  const items = await navigator.clipboard.read();
  const files: File[] = [];
  for (const item of items) {
    const type = item.types.find(mime => [...types.values()].includes(mime));
    if (!type) continue;
    const blob = await item.getType(type);
    files.push(new File([blob], `貼り付け画像-${files.length + 1}.${type.slice(6)}`, { type }));
  }
  if (!files.length) throw new Error("クリップボードに貼り付けられる画像がありません。");
  return files;
}

export async function droppedReplyImages(paths: readonly string[], current: number): Promise<File[]> {
  if (paths.length + current > REPLY_IMAGE_LIMIT) throw new Error("画像は4枚まで添付できます。");
  const files: File[] = [];
  for (const path of paths) {
    const name = path.split(/[\\/]/).pop() ?? "";
    const type = imageType(name);
    if (!type) throw new Error(invalid);
    const response = await fetch(convertFileSrc(path));
    if (!response.ok) throw new Error("画像を読み込めませんでした。");
    if (Number(response.headers.get("content-length")) > maxBytes) throw new Error(tooLarge);
    const blob = await response.blob();
    if (blob.size > maxBytes) throw new Error(tooLarge);
    files.push(new File([blob], name, { type }));
  }
  return files;
}

// An answer to a question takes one line. Only the breaks added before the image
// paths are joined: a break the operator typed stays and is refused with a reason.
export function joinAnswerImagePaths(text: string): string {
  const lines = text.split("\n");
  let end = lines.length;
  while (end > 1 && IMAGE_PATH_LINE.test(lines[end - 1])) end--;
  return [lines.slice(0, end).join("\n"), ...lines.slice(end)].join(" ");
}

// Preserve the original format and dimensions (including animated GIFs).
// Do not queue any PTY input until all files have been accepted and saved.
export async function withReplyImages(text: string, files: readonly File[]): Promise<string> {
  checkReplyImages(files, 0);
  const paths: string[] = [];
  for (const file of files) {
    const url = await readImageDataUrl(file);
    const data = url.slice(url.indexOf(",") + 1);
    // Bound each save before starting the next file or handing any text to the PTY.
    const path = await withTerminalDeadline(
      invoke<string>("save_dashboard_attachment", { mime: file.type, data }),
      "save_dashboard_attachment", SAVE_TIMEOUT_MS,
    ).catch(error => {
      if (error instanceof TerminalDeadlineError) throw new Error("画像の保存を時間内に確認できませんでした。");
      throw error;
    });
    if (!path || /[\r\n]/.test(path)) throw new Error("画像の保存先を確認できません。");
    paths.push(path);
  }
  return [text.trim() ? text.replace(/[\r\n]+$/, "") : "", ...paths].filter(Boolean).join("\n");
}
