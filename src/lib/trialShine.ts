import { createContext, useCallback, useContext } from "react";
import { observeVisibleAnimation } from "./trialVisibleAnimation";

/**
 * Whether the conversation view that holds the words may play their shine (C3f1 stage review F1B-01). T3's
 * `visibleAnimation` asks an IntersectionObserver, which measures rectangles: a pane the dashboard has hidden
 * with `visibility: hidden`, or a pane of a workspace that is not shown, still has its rectangle on the
 * screen, so the observer keeps saying "intersecting" and the shine keeps running behind the cover. The
 * conversation view says so with this context, and the words then are neither watched nor played.
 */
export const TrialShineContext = createContext(true);

/** The pause that `observeVisibleAnimation` gives an element it does not watch (it is not on screen). */
function pause(element: HTMLElement | SVGElement | null) {
  if (element === null) return;
  element.style.setProperty("--visible-animation-state", "paused");
  element.style.setProperty("--visible-animation-will-change", "auto");
}

/** The ref of words that shine: watched while the view may play them, paused and left alone while it may not. */
export function useTrialShineRef() {
  const allowed = useContext(TrialShineContext);
  return useCallback((element: HTMLElement | SVGElement | null) => {
    if (!allowed) {
      pause(element);
      return undefined;
    }
    return observeVisibleAnimation(element);
  }, [allowed]);
}
