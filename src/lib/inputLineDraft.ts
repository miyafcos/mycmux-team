/**
 * Tracks what the user has typed into the current input line of a session.
 *
 * The PTY owns the real line editor, so the app can never read the line back.
 * Mirroring the keystrokes we forward gets close enough for two jobs: knowing
 * how many characters a "clear the line" gesture has to erase, and offering to
 * put the text back if the gesture was a mistake. Anything we cannot model
 * (cursor movement, history recall, embedded newlines) drops the draft to
 * `clean: false`, and callers fall back to a bounded erase with no undo rather
 * than replaying text that may not match the screen.
 */

import { scanVtInput, type VtInputScanState } from "./vtInputScan";

export interface InputLineDraft {
  text: string;
  /** False once an unmodelled edit means `text` may no longer match the line. */
  clean: boolean;
  /** Incomplete ESC sequence held across chunks. */
  pending: string;
  /** True between bracketed-paste start and end markers. */
  inPaste: boolean;
}

/** Longer than any prompt a person types by hand; past this we stop mirroring. */
const MAX_DRAFT_LENGTH = 4000;
/** Erase budget when the draft is unusable. Backspace at column 0 is a no-op. */
export const BLIND_ERASE_COUNT = 500;

const DELETE = "\x7f";
const KILL_LINE = "\x15";

export const EMPTY_DRAFT: InputLineDraft = { text: "", clean: true, pending: "", inPaste: false };

function isPrintable(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code >= 0x20 && code !== 0x7f;
}

export function applyInputToDraft(draft: InputLineDraft, data: string): InputLineDraft {
  // A standalone Esc in an empty editor is not a cursor or history edit.
  if (data === "\x1b" && !draft.text && !draft.pending && !draft.inPaste) return draft;
  const state: VtInputScanState = { pending: draft.pending, inPaste: draft.inPaste };
  const tokens = scanVtInput(data, state);
  let { text, clean } = draft;
  let inPaste = draft.inPaste;

  for (const token of tokens) {
    if (token.kind === "sequence") {
      if (token.value === "\x1b[200~") inPaste = true;
      else if (token.value === "\x1b[201~") inPaste = false;
      if (token.effect === "unmodelled") clean = false;
      continue;
    }
    for (const character of token.value) {
      if (character === "\r" || character === "\n") {
        text = "";
        clean = true;
        inPaste = false;
        continue;
      }
      if (character === DELETE || character === "\b") {
        text = [...text].slice(0, -1).join("");
        continue;
      }
      if (character === KILL_LINE) {
        // Ctrl+U kills the line in every editor we drive, so the mirror stays exact.
        text = "";
        continue;
      }
      if (isPrintable(character)) {
        if (text.length + character.length > MAX_DRAFT_LENGTH) {
          // Once truncated, backspaces cannot make the mirror trustworthy.
          clean = false;
        } else {
          text += character;
        }
        continue;
      }
      clean = false;
    }
  }
  return { text, clean, pending: state.pending, inPaste };
}

/** Keystrokes that erase the line described by `draft`. */
export function eraseSequenceFor(draft: InputLineDraft): string {
  const count = draft.clean && draft.text.length > 0
    ? Math.min(draft.text.length, MAX_DRAFT_LENGTH)
    : BLIND_ERASE_COUNT;
  return DELETE.repeat(count);
}

/** Text to restore, or null when replaying it could desynchronise the line. */
export function restorableText(draft: InputLineDraft): string | null {
  return draft.clean && draft.text.length > 0 ? draft.text : null;
}

const draftsBySession = new Map<string, InputLineDraft>();
/** Lines set aside by sends under way, oldest first. Typing goes on into them: a refused send leaves its line in the terminal. */
const heldBySession = new Map<string, Array<{ draft: InputLineDraft }>>();

export function observeSessionInput(sessionId: string, data: string): void {
  draftsBySession.set(sessionId, applyInputToDraft(draftsBySession.get(sessionId) ?? EMPTY_DRAFT, data));
  heldBySession.get(sessionId)?.forEach(held => { held.draft = applyInputToDraft(held.draft, data); });
}

export function sessionDraft(sessionId: string): InputLineDraft {
  return draftsBySession.get(sessionId) ?? EMPTY_DRAFT;
}

export function resetSessionDraft(sessionId: string): void {
  draftsBySession.set(sessionId, EMPTY_DRAFT);
}

/** Starts a new record for a send. `settle(false)` puts the old line back, with everything typed since. */
export function holdSessionDraft(sessionId: string): { before: InputLineDraft; settle: (sent: boolean) => void } {
  const before = sessionDraft(sessionId);
  const mine = { draft: before };
  const held = heldBySession.get(sessionId) ?? [];
  held.push(mine);
  heldBySession.set(sessionId, held);
  resetSessionDraft(sessionId);
  return {
    before,
    settle: (sent) => {
      const at = held.indexOf(mine);
      if (at < 0 || heldBySession.get(sessionId) !== held) return;
      held.splice(at, 1);
      if (!held.length) heldBySession.delete(sessionId);
      if (sent) return;
      // The next send under way set this same line aside. Without one, it is the line being typed now.
      if (held[at]) held[at].draft = mine.draft;
      else draftsBySession.set(sessionId, mine.draft);
    },
  };
}

export function forgetSessionDraft(sessionId: string): void {
  draftsBySession.delete(sessionId);
  heldBySession.delete(sessionId);
}
