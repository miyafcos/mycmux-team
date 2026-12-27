type SavedAttributes = Map<HTMLElement, { inert: string | null; hidden: string | null }>;

interface Isolation {
  depth: number;
  origin: HTMLElement | null;
  background: SavedAttributes;
  // Confirmations are queued, so only one can cover the ordinary overlays.
  coveredOverlays?: SavedAttributes;
}

const roots = new WeakMap<HTMLElement, Isolation>();

function isolate(element: HTMLElement, saved: SavedAttributes): void {
  if (saved.has(element)) return;
  saved.set(element, { inert: element.getAttribute("inert"), hidden: element.getAttribute("aria-hidden") });
  element.setAttribute("inert", "");
  element.setAttribute("aria-hidden", "true");
}

function restore(saved: SavedAttributes): void {
  for (const [element, { inert, hidden }] of saved) {
    if (inert === null) element.removeAttribute("inert");
    else element.setAttribute("inert", inert);
    if (hidden === null) element.removeAttribute("aria-hidden");
    else element.setAttribute("aria-hidden", hidden);
  }
}

/** Portaled dialogs follow the app screen in paint order. A fading dialog no longer owns the keys. */
export function frontDialog(): HTMLElement | null {
  const dialogs = document.querySelectorAll<HTMLElement>(
    ".cmux-overlay-panel[role='dialog'], .cmux-popover-panel[role='dialog'], [aria-modal='true']",
  );
  const zoomHidden = "[data-cmux-zoom-active='true'] [data-cmux-hide-during-pane-zoom='true']";
  return [...dialogs].reverse().find((panel) => !panel.closest(`[inert], [hidden], .is-closing, ${zoomHidden}`)) ?? null;
}

export function overlayPortalTarget(): HTMLElement {
  return document.querySelector<HTMLElement>("[data-cmux-themed-root]")
    ?? document.querySelector<HTMLElement>("[data-cmux-app-font-scope]")
    ?? document.body;
}

/** Keep the field from before the first dialog, even if that dialog closes first. */
export function captureOverlayFocus(root: HTMLElement) {
  const previous = document.activeElement as HTMLElement | null;
  const existing = roots.get(root);
  const origin = existing ? existing.origin : previous;
  return {
    origin,
    restore() {
      const active = document.activeElement;
      if (active && active !== document.body && active !== previous) return;
      const state = roots.get(root);
      if (state?.coveredOverlays) return;
      if (!state) {
        if (canRestoreFocus(origin)) origin.focus();
        return;
      }
      // A panel mounted under a confirmation never got its initial focus.
      const panel = [...root.querySelectorAll<HTMLElement>(".cmux-overlay-panel[role='dialog']")]
        .reverse().find(canRestoreFocus);
      if (!panel) return;
      if (canRestoreFocus(previous) && panel.contains(previous)) previous.focus();
      else panel.focus();
    },
  };
}

function canRestoreFocus(element: HTMLElement | null): element is HTMLElement {
  return !!element && typeof element.focus === "function" && document.contains(element)
    && !element.closest?.("[inert], [hidden], :disabled");
}

export function confirmationCovers(root: HTMLElement): boolean {
  return roots.get(root)?.coveredOverlays !== undefined;
}

/** A confirmation and a React overlay may open and close in either order. */
export function isolateOverlayBackground(
  root: HTMLElement, kind: "overlay" | "confirmation", origin: HTMLElement | null,
): () => void {
  let state = roots.get(root);
  if (!state) {
    state = { depth: 0, origin, background: new Map() };
    roots.set(root, state);
  }
  state.depth++;
  if (kind === "confirmation") state.coveredOverlays = new Map();
  for (const child of root.children) {
    if (!(child instanceof HTMLElement) || child.hasAttribute("data-cmux-app-confirmation")) continue;
    if (!child.hasAttribute("data-cmux-overlay-root")) isolate(child, state.background);
    else if (state.coveredOverlays) {
      // React owns both attributes for the duration of the exit animation.
      if (child.classList.contains("is-closing")) state.coveredOverlays.delete(child);
      else isolate(child, state.coveredOverlays);
    }
  }
  return () => {
    if (kind === "confirmation" && state.coveredOverlays) {
      restore(state.coveredOverlays);
      state.coveredOverlays = undefined;
    }
    if (--state.depth === 0) {
      restore(state.background);
      roots.delete(root);
    }
  };
}
