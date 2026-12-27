import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { IMAGE_PATH_LINE } from "../../lib/composerMessageMatch";
import { cmdForDrop } from "../../lib/cmdTab";
import { quoteDroppedPath } from "../../lib/droppedPath";
import { isDirectory } from "../../lib/ipc";
import { mentionTokenFromRecipient, type MentionRecipient } from "../../lib/mentionModel";
import { useComposerStore, type ComposerQuestionGuard, type PaneSendDraft } from "../../stores/composerStore";
import { TOAST_UNDO_DISMISS_MS, useToastStore, type ToastAction } from "../../stores/toastStore";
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

// A dismissed toast must not be the last copy of a draft. Keep the action by session across tab switches.
type DraftNotice = ToastAction & { id: string; message: string };
const useDraftNotices = create<{ items: DraftNotice[]; parked: DraftNotice[] }>(() => ({ items: [], parked: [] }));

/** Sessions with a stopped draft that only its notice, on screen or put away, can still give back. */
export const parkedDraftSessions = (): string[] => useDraftNotices.getState().parked.map(item => item.id);
export const onParkedDraftsChanged = (listener: () => void): (() => void) => useDraftNotices.subscribe(listener);

function draftOccupied(state: ReturnType<typeof useComposerStore.getState>, id: string, manual: boolean, owner?: symbol) {
  const pending = state.pendingBySession[id];
  return state.closingSessions.has(id) || !!(pending && (manual || pending.owner !== owner))
    || (manual ? !!state.draftBySession[id] : state.draftBySession[id] !== undefined)
    || !!state.dashboardImagesBySession[id]?.length || !!state.mentionTokensBySession[id]?.length
    || !!state.questionGuardBySession[id];
}

export function useStoppedDraftNotice(id: string | null) {
  const notice = useDraftNotices(state => state.items.find(item => item.id === id));
  const disabled = useComposerStore(state => !!notice && draftOccupied(state, notice.id, true));
  return notice && { ...notice, disabled };
}

export function unwrittenTargetChange(outcome: {
  reason?: string; textWritten?: boolean; enterWritten?: boolean; writeMayHaveOccurred?: boolean;
}): boolean {
  return outcome.reason === "target_changed" && !outcome.textWritten && !outcome.enterWritten && !outcome.writeMayHaveOccurred;
}

// Restore the editor's original files, never the extra path lines used on the wire.
export function restoreStoppedDraft(id: string, message: string, draft: {
  text: string;
  images?: readonly File[];
  recipients?: readonly MentionRecipient[];
  questionGuard?: ComposerQuestionGuard;
  paneSend?: PaneSendDraft;
  /** The bubble that holds the text until it is back. */
  messageId?: string;
}, owner?: symbol): boolean {
  const restore = (manual: boolean): boolean => {
    const state = useComposerStore.getState();
    if (draftOccupied(state, id, manual, owner)) return false;
    if (draft.paneSend) {
      const pending = state.paneSendsBySession[id]?.find(entry => entry.id === draft.paneSend?.id);
      if (!pending || pending.moved || pending.transfers?.length) return false;
    }
    for (const member of draft.recipients ?? []) state.addMentionToken(id, mentionTokenFromRecipient(member));
    state.setDraft(id, draft.text, draft.messageId);
    if (draft.images?.length) state.setDashboardImages(id, draft.images);
    if (draft.questionGuard) {
      state.setCommandKind(id, "answer-forward");
      state.setQuestionGuard(id, draft.questionGuard);
    }
    return true;
  };
  if (restore(false)) return true;
  let restored = false;
  const action: DraftNotice = {
    id, message, label: "入力欄に戻す",
    run: () => {
      if (restored || !restore(true)) return;
      if (draft.paneSend) useComposerStore.getState().finishPaneSend(draft.paneSend, "unconfirmed");
      restored = true;
      useDraftNotices.setState(({ items, parked }) => ({
        items: items.filter(item => item !== action), parked: parked.filter(item => item !== action),
      }));
    },
  };
  // The composer store still holds the text of a pane send.
  if (!draft.paneSend) useDraftNotices.setState(({ parked }) => ({ parked: [...parked, action] }));
  const toast = useToastStore.getState().pushToast(message, "warning", action, undefined, TOAST_UNDO_DISMISS_MS);
  const unsubscribe = useToastStore.subscribe(({ toasts }) => {
    if (toasts.some(item => item.id === toast)) return;
    unsubscribe();
    if (!restored) useDraftNotices.setState(({ items }) => ({ items: [...items, action] }));
  });
  return false;
}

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

export async function droppedReplyPaths(paths: readonly string[], sessionId?: string): Promise<string | null> {
  if (!paths.length || paths.some(path => !path || /[\x00-\x1f]/.test(path))) throw new Error("パスを確認できませんでした。");
  const quotePaths = async () => {
    const cmd = sessionId !== undefined && await cmdForDrop(sessionId, paths);
    return paths.map(path => quoteDroppedPath(path, JSON.stringify, cmd)).join(" ");
  };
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
