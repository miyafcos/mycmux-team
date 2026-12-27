import { IMAGE_PATH_LINE } from "../../lib/composerMessageMatch";
import { useComposerStore } from "../../stores/composerStore";
import { useToastStore } from "../../stores/toastStore";

// A tab may change windows while the partial paste stays on its PTY.
// Share only the PTY generation. Never put the pasted text in this marker.
const codexPartialDrafts = new Map<string, number>();
const partialDraftKey = (id: string) => "mycmux.codexPartialDraft.v1:" + id;

export function partialDraftEpoch(id: string): number | undefined {
  try {
    const value = localStorage.getItem(partialDraftKey(id));
    return value === null ? codexPartialDrafts.get(id) : Number(value);
  } catch { return codexPartialDrafts.get(id); }
}

export function markPartialDraft(id: string, epoch?: number): void {
  if (epoch === undefined) codexPartialDrafts.delete(id);
  else codexPartialDrafts.set(id, epoch);
  try {
    if (epoch === undefined) localStorage.removeItem(partialDraftKey(id));
    else localStorage.setItem(partialDraftKey(id), String(epoch));
  } catch { /* A window without storage still guards its own PTY. */ }
}

export const CODEX_DRAFT_REMAINING = "端末に文が残っています。端末の入力欄を空にしてから、もう一度送ってください。";

/** Files carried by a paste without text. A paste that has text stays a text paste. */
export function pastedFiles(data: DataTransfer | null): File[] {
  if (!data || data.getData?.("text/plain")) return [];
  const files = Array.from(data.files ?? []);
  if (files.length) return files;
  return Array.from(data.items ?? []).flatMap(item => item.kind === "file" ? item.getAsFile() ?? [] : []);
}

/** Image paths attached in this window. Typed paths stay where the user put them. */
const attachedPaths = new Set<string>();
// Saved pastes are still recognized after a reload has emptied the set.
const SAVED_ATTACHMENT = /[\\/]\.mycmux[^\\/]*[\\/]attachments[\\/]/;

export function isAttachedImagePath(path: string): boolean {
  return IMAGE_PATH_LINE.test(path) && (attachedPaths.has(path) || SAVED_ATTACHMENT.test(path));
}

/** A send waits only for the image paths at its end, so attached ones move there. */
export function attachedImagesLast(draft: string): string {
  const lines = draft.split("\n");
  const attached = (line: string): boolean => isAttachedImagePath(line.trimEnd());
  const images = lines.filter(attached);
  if (!images.length) return draft;
  const text = lines.filter(line => !attached(line)).join("\n").replace(/^\n+/, "").trimEnd();
  return [text, ...images].filter(Boolean).join("\n");
}

export interface Caret {
  value: string;
  start: number;
  end: number;
}

export function caretOf(field: HTMLTextAreaElement | null): Caret | null {
  return field ? { value: field.value, start: field.selectionStart, end: field.selectionEnd } : null;
}

/** The caret follows appended paths only from an end the user has not moved on from. */
export function caretAfterAppend(before: Caret | null, now: Caret, next: string): [number, number] {
  const untouched = before?.value === now.value && before.start === now.start && before.end === now.end;
  // At the start of an empty last line, staying put would type into the first path.
  const emptyLine = !now.value || now.value.endsWith("\n");
  return now.start === now.value.length && (untouched || emptyLine) ? [next.length, next.length] : [now.start, now.end];
}

/** Rewriting a field during an IME conversion breaks its text, so writes wait for the end. */
export function compositionGate() {
  let composing = false;
  const waiting: Array<() => void> = [];
  return {
    start: (): void => { composing = true; },
    end: (): void => {
      composing = false;
      waiting.splice(0).forEach(resume => resume());
    },
    settled: (): Promise<void> => composing ? new Promise(resolve => waiting.push(resolve)) : Promise.resolve(),
  };
}

/**
 * Add paths to the end of a session's draft and return the new draft, or null
 * when it cannot be edited. Image paths go on lines of their own: that is how
 * the dashboard column sends them, and the send waits for such lines to load.
 */
export function addPathsToDraft(sessionId: string, paths: string, ownLines: boolean): string | null {
  const composer = useComposerStore.getState();
  if (composer.closingSessions.has(sessionId)) return null;
  if (composer.pendingBySession[sessionId]?.mode === true) {
    useToastStore.getState().pushToast("送信の確認中です。確認が終わってから、もう一度添付してください。", "warning");
    return null;
  }
  const draft = composer.draftBySession[sessionId] ?? "";
  const gap = !draft || (ownLines ? draft.endsWith("\n") : /\s$/.test(draft)) ? "" : ownLines ? "\n" : " ";
  const next = draft + gap + paths + (ownLines ? "\n" : " ");
  if (ownLines) paths.split("\n").forEach(path => attachedPaths.add(path.trimEnd()));
  composer.setDraft(sessionId, next);
  return next;
}
