/**
 * Whether the user is at the app: one of its windows is in front, and the mouse or a
 * key was used there within the last minute. The windows share the answer, so that a
 * conversation on a second monitor counts while the user works on the first.
 */
import { windowLabel } from "./windowContext";

const FRONT_WINDOW_KEY = "mycmux:front-window";
const LAST_INPUT_KEY = "mycmux:last-input-at";
const PRESENT_MS = 60_000;
const WRITE_EVERY_MS = 1_000;

function store(change: (storage: Storage) => void): void {
  try {
    change(window.localStorage);
  } catch {
    // The next input or focus tries again.
  }
}

/** Runs once in every window. Returns how to stop it. */
export function watchUserPresence(): () => void {
  const label = windowLabel();
  let written = 0;
  const used = () => {
    const now = Date.now();
    if (!document.hasFocus() || Math.abs(now - written) < WRITE_EVERY_MS) return;
    written = now;
    store((storage) => storage.setItem(LAST_INPUT_KEY, String(now)));
  };
  // Coming to the front is not the user's doing every time, so it is no input.
  const came = () => store((storage) => storage.setItem(FRONT_WINDOW_KEY, label));
  // The window that takes over may have written its name already.
  const left = () => store((storage) => {
    if (storage.getItem(FRONT_WINDOW_KEY) === label) storage.removeItem(FRONT_WINDOW_KEY);
  });
  const options = { capture: true, passive: true } as const;
  const inputs = ["pointermove", "pointerdown", "wheel", "keydown"] as const;
  if (document.hasFocus()) came();
  else left();
  for (const input of inputs) window.addEventListener(input, used, options);
  window.addEventListener("focus", came);
  window.addEventListener("blur", left);
  return () => {
    for (const input of inputs) window.removeEventListener(input, used, options);
    window.removeEventListener("focus", came);
    window.removeEventListener("blur", left);
  };
}

export function isUserPresent(now = Date.now()): boolean {
  try {
    const at = Number(window.localStorage.getItem(LAST_INPUT_KEY));
    return window.localStorage.getItem(FRONT_WINDOW_KEY) !== null && at > 0 && Math.abs(now - at) <= PRESENT_MS;
  } catch {
    return false;
  }
}
