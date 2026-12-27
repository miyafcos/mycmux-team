import { SIDEBAR_DEFAULT_WIDTH } from "./constants";

/** Settings docked beside the running app, so a change is judged on the real screen. */
export type DockLayout =
  | { side: false }
  | { side: true; panelWidth: number; shift: number };

export const DOCK_NARROW_WIDTH = 1080;
const PANEL_WIDTH = 656;
const PANEL_SHARE = 0.6;
// The same space as --cmux-overlay-gutter, left of the panel and between it and the screen.
const GAP = 16;
const MIN_SCREEN_WIDTH = 560;
// The compact slider, borders, body padding and scrollbar must all fit at 150%.
const MIN_BODY_WIDTH = 400;

export function settingsNavAbove(dock: DockLayout | undefined, viewportWidth: number, navWidth: number): boolean {
  // The full overlay has 48px of insets; the lower dock fills the space between the gutters.
  const width = dock?.side ? dock.panelWidth : viewportWidth - (dock ? 2 * GAP : 48);
  return viewportWidth > 0 && width < navWidth + MIN_BODY_WIDTH;
}

export function dockLayout({ viewportWidth, uiFontScale, sidebarWidth, pixelRatio }: {
  viewportWidth: number;
  uiFontScale: number;
  sidebarWidth: number;
  pixelRatio: number;
}): DockLayout {
  if (viewportWidth <= DOCK_NARROW_WIDTH) return { side: false };
  const extraSidebar = Math.max(0, sidebarWidth - SIDEBAR_DEFAULT_WIDTH);
  const screenWidth = sidebarWidth ? MIN_SCREEN_WIDTH + extraSidebar : 0;
  const panelWidth = Math.round(Math.min(
    PANEL_WIDTH * Math.max(1, uiFontScale),
    viewportWidth * PANEL_SHARE,
    Math.max(MIN_BODY_WIDTH, viewportWidth - screenWidth - 2 * GAP),
  ));
  const shift = panelWidth + 2 * GAP;
  // A shift that ends between two device pixels would blur the terminal's text.
  const ratio = pixelRatio || 1;
  return { side: true, panelWidth, shift: Math.round(shift * ratio) / ratio };
}

const APP_SCREEN = "[data-cmux-app-screen]";
// The list of a pane's other tabs is portaled beside the screen and holds close and pin buttons.
const GUARDED = `${APP_SCREEN}, .pane-tab-menu`;
const SWITCHES = "[data-dnd-workspace-target-id], [data-live-tail-tab], [data-trial-tab], .pane-active-heading, .pane-hidden-tabs, .pane-tab-menu-row";

const POINTER_EVENTS = [
  "pointerdown", "pointerup", "pointermove", "mousedown", "mouseup", "mousemove",
  "click", "dblclick", "auxclick", "contextmenu", "dragstart", "drop", "touchstart", "touchend",
];
const INPUT_EVENTS = [
  "keydown", "keypress", "keyup", "beforeinput", "input", "paste", "cut",
  "compositionstart", "compositionupdate", "compositionend",
];

let heldScreens = 0;
let dockRevision = 0;

export function isScreenDocked(): boolean {
  return heldScreens > 0;
}

/** A pending OS drop must also notice a dock that opened and closed while it waited. */
export function screenDockRevision(): number {
  return dockRevision;
}

function stop(event: Event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

function guardInput(target: EventTarget, guard: (event: Event) => void) {
  const types = [...POINTER_EVENTS, ...INPUT_EVENTS, "wheel"];
  for (const type of types) target.addEventListener(type, guard, { capture: true, passive: false });
  return () => {
    for (const type of types) target.removeEventListener(type, guard, true);
  };
}

/** Events in a document preview do not bubble to the window containing the settings. */
export function holdDockedFrame(doc: Document): () => void {
  return guardInput(doc.defaultView ?? doc, event => {
    if (!isScreenDocked()) return;
    if (event.type === "wheel" && !(event as WheelEvent).ctrlKey) return;
    stop(event);
  });
}

function isSwitch(target: Element): boolean {
  const hit = target.closest(SWITCHES);
  if (!hit) return false;
  // A row's close button or rename box is not a switch.
  const control = target.closest("button, input");
  return !control || control === hit;
}

/**
 * While the settings are docked, the screen beside them only switches workspaces and tabs and scrolls:
 * nothing typed or clicked there reaches a running conversation. Returns the release.
 */
export function holdDockedScreen(panel: HTMLElement): () => void {
  const view = panel.ownerDocument.defaultView!;
  heldScreens++;
  dockRevision++;
  const guard = (event: Event) => {
    const target = event.target;
    if (!(target instanceof view.Element)) return;
    if (!target.closest(GUARDED)) return;
    if (!panel.classList.contains("is-closing")) {
      if (event.type === "wheel" && !(event as WheelEvent).ctrlKey) return;
      if (event.type === "click" && isSwitch(target)) return;
    }
    stop(event);
  };
  // Switching a tab focuses its terminal; the keyboard has to stay with the settings.
  const keepFocus = (event: Event) => {
    if (!panel.classList.contains("is-closing") && event.target instanceof view.Element && event.target.closest(GUARDED)) {
      panel.focus({ preventScroll: true });
    }
  };
  const releaseInput = guardInput(view, guard);
  view.addEventListener("focusin", keepFocus, true);
  return () => {
    heldScreens--;
    releaseInput();
    view.removeEventListener("focusin", keepFocus, true);
  };
}
