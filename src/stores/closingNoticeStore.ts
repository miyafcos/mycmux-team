import { create } from "zustand";
import { useToastStore } from "./toastStore";

/**
 * C3 R0 (design §2.2 no. 2, review R2-028): what a window shows from the person agreeing to close it
 * until it is gone. Putting the window's conversations away can take about a minute, and with nothing
 * on screen the X looked like it had done nothing. The words follow the confirmation the person just
 * answered ("mycmux を終了します" / "このウィンドウを閉じます", `paneCloseConfirmation.ts`).
 */
export const CLOSING_NOTICE_QUIT = "mycmux を終了しています…";
export const CLOSING_NOTICE_WINDOW = "このウィンドウを閉じています…";
/** A torn-out tab's window closed from its band's ×, which asks "このタブを閉じます" (review Q-2). */
export const CLOSING_NOTICE_TAB = "タブを閉じています…";

/**
 * The longest a close that still works can take, with room to spare (review Q-3): the saves before it
 * wait at most 4 s each (four of them), putting the conversations away at most 100 s
 * (`TRIAL_CLOSE_WAIT_MS`) plus the last answer (at most 20 s, `TRIAL_CLOSE_ANSWER_LIMIT_MS`, review
 * R3-2), and the destroy 4 s; about 140 s in all.
 */
export const CLOSING_NOTICE_LIMIT_MS = 150_000;
/**
 * Said when the window is still there at the limit; the window is usable again. It names no window: the
 * words before it may have been about a tab or quitting (review R2-8). The close may still be finishing,
 * so the person is asked to wait first (review R2-2).
 */
export const CLOSING_NOTICE_UNCONFIRMED = "閉じ終えたことを確認できませんでした。少し待ってから、もう一度閉じてください。";
/**
 * Said to another request to close while the close the person agreed to has not returned (review R2-2):
 * through the window's X, Alt+F4 or the taskbar, or a torn-out tab's band × (review R3-1).
 */
export const CLOSING_STILL_RUNNING = "前の閉じる処理がまだ終わっていません。少し待ってから、もう一度閉じてください。";

interface ClosingNoticeState {
  text: string | null;
}

export const useClosingNoticeStore = create<ClosingNoticeState>(() => ({ text: null }));

let limit: ReturnType<typeof setTimeout> | null = null;
/** Which showing the words on screen belong to; a close takes down only its own (review R2-1). */
let shown = 0;

/**
 * A trial close is running in this window, from the request that began it until it returns (review
 * R3-1). One mark for every way to close the window: its X (Alt+F4 and the taskbar come the same way), a
 * torn-out tab's band × and a framed window's ×. A request one way does not prepare, ask or cancel the
 * close another way began. `said`: the close has put up its words (`turnAwayTrialClose`).
 *
 * The mark has no limit of its own. Every wait in a close ends but the person's answer, and the answers
 * from Rust have their own limit (review R3-2, `TRIAL_CLOSE_ANSWER_LIMIT_MS`). A limit here would let a
 * second close in while the person still answers the first, and the second's end cancelled the first's
 * plan (review R2-1).
 */
let running: { mark: number; said: boolean } | null = null;
let marks = 0;

function show(text: string): number {
  if (limit !== null) clearTimeout(limit);
  // A close whose last step never answers (a returned window whose destroy timed out, a call into Rust
  // that does not return) would otherwise cover the window for good.
  limit = setTimeout(() => {
    limit = null;
    if (useClosingNoticeStore.getState().text === null) return;
    useClosingNoticeStore.setState({ text: null });
    useToastStore.getState().pushToast(CLOSING_NOTICE_UNCONFIRMED, "warning");
  }, CLOSING_NOTICE_LIMIT_MS);
  useClosingNoticeStore.setState({ text });
  if (running !== null) running.said = true;
  shown += 1;
  return shown;
}

/**
 * `peerWindowCount` is the count the confirmation was shown with: none left means mycmux quits. Returns
 * the showing, for `clearClosingNotice`.
 */
export function showClosingNotice(peerWindowCount: number): number {
  return show(peerWindowCount > 0 ? CLOSING_NOTICE_WINDOW : CLOSING_NOTICE_QUIT);
}

export function showTabClosingNotice(): number {
  return show(CLOSING_NOTICE_TAB);
}

/**
 * While the window says it is closing, another request to close it is turned away (review Q-1): it
 * would prepare and ask again, be refused as busy and take the words down. The mark goes with the
 * words, so the limit above lowers both.
 */
export function isClosingNoticeShown(): boolean {
  return useClosingNoticeStore.getState().text !== null;
}

/** Begins a close's mark, or returns `undefined` while another close holds one. */
export function beginTrialClose(): number | undefined {
  if (running !== null) return undefined;
  marks += 1;
  running = { mark: marks, said: false };
  return marks;
}

/** Ends the mark `beginTrialClose` gave; another close's mark is left alone. */
export function endTrialClose(mark: number | undefined): void {
  if (mark !== undefined && running?.mark === mark) running = null;
}

export function isTrialCloseRunning(): boolean {
  return running !== null;
}

/**
 * Turns away a request to close while another close holds the mark. Nothing is said while that close
 * has not put up its words (the person is being asked) or while they are up. Once the limit took them
 * down, `CLOSING_STILL_RUNNING` says why the request does nothing (review R2-2; every way to close since
 * R3-1).
 */
export function turnAwayTrialClose(): void {
  if (running?.said && !isClosingNoticeShown()) useToastStore.getState().pushToast(CLOSING_STILL_RUNNING, "warning");
}

/** Test-only: the window's close mark starts over (a destroyed webview takes it with it). */
export function __resetTrialCloseForTests(): void {
  running = null;
}

/**
 * The window stays open after all, so it is usable again. With a showing, only those words are taken
 * down: a close that ends late must not take down the words of a close that came after it (review R2-1,
 * R2-2). Without one (the window's state is reset, a returned window becomes normal), any words go.
 */
export function clearClosingNotice(showing?: number): void {
  if (showing !== undefined && showing !== shown) return;
  if (limit !== null) {
    clearTimeout(limit);
    limit = null;
  }
  if (useClosingNoticeStore.getState().text !== null) useClosingNoticeStore.setState({ text: null });
}
