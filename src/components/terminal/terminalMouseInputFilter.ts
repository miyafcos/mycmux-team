import type { IBuffer, IEvent, Terminal } from "@xterm/xterm";
import { chunkedWrite, registerTerminalCacheEvictionCleanup } from "./terminalCache";
import { shouldSuppressWheelFocusInput } from "./terminalFocusHelpers";
import { bump as bumpPaintStat } from "../../lib/paintStats";
import { isScreenDocked } from "../../lib/settingsDock";
import { normalizeChatFontSize, useThemeStore } from "../../stores/themeStore";
import { conversationTextSize } from "../layout/themeVars";

export type FilteredTerminalInput = {
  data: string;
  hasNonWheelInput: boolean;
};

const terminalMouseModeOutputTailBySession = new Map<string, string>();
const resyncMouseTails = new Set<string>();

// xterm selects a tracking protocol and an encoding independently. Wheel
// forwarding has its own, deliberately more permissive compatibility rules.
interface ClickMode {
  tracking?: "9" | "1000" | "1002" | "1003";
  encoding?: "1006" | "1016";
  continuity?: symbol;
}
const clickModes = new Map<string, ClickMode>();
const terminalMouseReportModeBySession = new Set<string>();
const terminalSgrMouseReportBySession = new Set<string>();

export function hasTerminalClickMode(sessionId: string): boolean {
  return clickModes.get(sessionId)?.continuity !== undefined;
}

export function resetTerminalMouseModeStream(sessionId: string): void {
  terminalMouseModeOutputTailBySession.delete(sessionId);
  resyncMouseTails.delete(sessionId);
  clickModes.delete(sessionId);
}

registerTerminalCacheEvictionCleanup((sessionId) => {
  resetTerminalMouseModeStream(sessionId);
  terminalMouseReportModeBySession.delete(sessionId);
  terminalSgrMouseReportBySession.delete(sessionId);
});

function isTerminalWheelMouseButton(button: number): boolean {
  return Number.isFinite(button) && (button & 64) === 64;
}

function stripTerminalMouseInputSequences(data: string): string {
  return data
    // SGR mouse reporting: ESC [ < button ; col ; row M/m
    .replace(/\x1b\[<\d+(?:;\d+){2}[mM]/g, "")
    // urxvt-style mouse reporting: ESC [ button ; col ; row M/m
    .replace(/\x1b\[\d+(?:;\d+){2}[mM]/g, "")
    // X10 / normal tracking: ESC [ M followed by three encoded bytes
    .replace(/\x1b\[M[\s\S]{3}/g, "");
}

function stripTerminalWheelInputSequences(data: string): string {
  return data
    .replace(/\x1b\[<(\d+)(;\d+){2}[mM]/g, (sequence, button: string) =>
      isTerminalWheelMouseButton(Number(button)) ? "" : sequence,
    )
    .replace(/\x1b\[(\d+)(;\d+){2}[mM]/g, (sequence, button: string) =>
      isTerminalWheelMouseButton(Number(button)) ? "" : sequence,
    )
    .replace(/\x1b\[M([\s\S])([\s\S])([\s\S])/g, (sequence, button: string) => {
      const buttonCode = button.charCodeAt(0) - 32;
      return isTerminalWheelMouseButton(buttonCode) ? "" : sequence;
    });
}

function stripTerminalFocusInputSequences(data: string): string {
  return data.replace(/\x1b\[[IO]/g, "");
}

const TERMINAL_MOUSE_MODE_PARAMS = new Set(["9", "1000", "1002", "1003", "1005", "1006", "1007", "1015", "1016"]);
const TERMINAL_MOUSE_MODE_CONTROL_SEQUENCE_RE = /\x1b(?:\[\?([0-9;]+)([hl])|c)/g;
const TERMINAL_MOUSE_MODE_CONTROL_PARTIAL_RE = /\x1b(?:\[\??[0-9;]*)?$/;
const TERMINAL_MOUSE_REPORT_PARAMS = new Set(["9", "1000", "1002", "1003", "1005", "1006", "1015", "1016"]);

function updateTerminalMouseReportMode(sessionId: string | undefined, parts: string[], final: string): void {
  if (!sessionId || !parts.some((part) => TERMINAL_MOUSE_REPORT_PARAMS.has(part))) return;
  if (final === "h") {
    terminalMouseReportModeBySession.add(sessionId);
    if (parts.includes("1006")) {
      terminalSgrMouseReportBySession.add(sessionId);
    }
    return;
  }
  terminalMouseReportModeBySession.delete(sessionId);
  terminalSgrMouseReportBySession.delete(sessionId);
}

function updateClickMode(sessionId: string, parts: string[], enabled: boolean): void {
  const previous = clickModes.get(sessionId);
  let { tracking, encoding, continuity } = previous ?? {};
  for (const part of parts) {
    switch (part) {
      case "9": case "1000": case "1002": case "1003":
        tracking = enabled ? part : undefined;
        break;
      case "1006": case "1016":
        encoding = enabled ? part : undefined;
        break;
      default: continue;
    }
    if (encoding === "1006" && tracking !== undefined && tracking !== "9") continuity ??= Symbol();
    else continuity = undefined;
  }
  if (tracking !== previous?.tracking || encoding !== previous?.encoding || continuity !== previous?.continuity) {
    clickModes.set(sessionId, { tracking, encoding, continuity });
  }
}

export function stripTerminalMouseModeControlSequences(data: string, sessionId?: string): string {
  return stripMouseControls(data, sessionId, 0);
}

function stripMouseControls(data: string, sessionId: string | undefined, wheelFrom: number): string {
  return data.replace(TERMINAL_MOUSE_MODE_CONTROL_SEQUENCE_RE, (sequence, params: string, final: string, offset: number) => {
    if (sequence === "\x1bc") { // RIS resets both mouse settings. Let xterm reset its screen too.
      if (sessionId) clickModes.delete(sessionId);
      return sequence;
    }
    const parts = params.split(";").filter(Boolean);
    if (sessionId) updateClickMode(sessionId, parts, final === "h");
    if (offset >= wheelFrom) updateTerminalMouseReportMode(sessionId, parts, final);
    const remaining = parts.filter((part) => !TERMINAL_MOUSE_MODE_PARAMS.has(part));
    if (remaining.length === parts.length) return sequence;
    return remaining.length === 0 ? "" : `\x1b[?${remaining.join(";")}${final}`;
  });
}

export function createTerminalMouseModeControlFilter(): (data: string) => string {
  let pendingTail = "";
  return (data: string): string => {
    const combined = `${pendingTail}${data}`;
    const partialMatch = TERMINAL_MOUSE_MODE_CONTROL_PARTIAL_RE.exec(combined);
    pendingTail = partialMatch?.[0] ?? "";
    const ready = pendingTail ? combined.slice(0, -pendingTail.length) : combined;
    return stripTerminalMouseModeControlSequences(ready);
  };
}

export function stripTerminalMouseModeControlSequencesForSession(sessionId: string, data: string): string {
  return stripSessionMouseControls(sessionId, data, true);
}

export function stripTerminalMouseModeControlSequencesForResync(
  sessionId: string, data: string, persistedChars = 0,
): string {
  if (!persistedChars) return stripSessionMouseControls(sessionId, data, false);
  // A saved prefix belongs to an earlier process. Even its final incomplete
  // escape must not be completed by the first bytes from the new process.
  const replayText = data.slice(0, persistedChars).replace(TERMINAL_MOUSE_MODE_CONTROL_PARTIAL_RE, "");
  return stripTerminalMouseModeControlSequences(replayText)
    + stripSessionMouseControls(sessionId, data.slice(persistedChars), false);
}

function stripSessionMouseControls(sessionId: string, data: string, live: boolean): string {
  const pendingTail = terminalMouseModeOutputTailBySession.get(sessionId) ?? "";
  // A DECSET/DECRST may straddle the snapshot and the next live batch. Strip
  // it once, but only wholly live sequences may change the legacy wheel flags.
  const wheelFrom = !live ? Infinity : resyncMouseTails.has(sessionId) ? pendingTail.length : 0;
  const combined = `${pendingTail}${data}`;
  const partialMatch = TERMINAL_MOUSE_MODE_CONTROL_PARTIAL_RE.exec(combined);
  const partialTail = partialMatch?.[0] ?? "";
  const ready = partialTail ? combined.slice(0, -partialTail.length) : combined;
  if (partialTail) {
    terminalMouseModeOutputTailBySession.set(sessionId, partialTail);
  } else {
    terminalMouseModeOutputTailBySession.delete(sessionId);
  }
  if (partialTail && ready.length < wheelFrom) resyncMouseTails.add(sessionId);
  else resyncMouseTails.delete(sessionId);
  return stripMouseControls(ready, sessionId, wheelFrom);
}

function hasTerminalUserInput(data: string): boolean {
  return stripTerminalFocusInputSequences(stripTerminalWheelInputSequences(data)).length > 0;
}

export function filterTerminalMouseInputSequences(data: string): FilteredTerminalInput {
  const inputData = stripTerminalMouseInputSequences(data);
  return {
    data: inputData,
    hasNonWheelInput: hasTerminalUserInput(inputData),
  };
}

export function filterWheelFocusInputSequences(
  sessionId: string,
  input: FilteredTerminalInput,
): FilteredTerminalInput {
  if (!input.data || !shouldSuppressWheelFocusInput(sessionId)) return input;
  const data = stripTerminalFocusInputSequences(input.data);
  if (data === input.data) return input;
  return {
    data,
    hasNonWheelInput: hasTerminalUserInput(data),
  };
}

const WHEEL_DELTA_LINE = 1;
const WHEEL_DELTA_PAGE = 2;

let pendingZoomAmount = 0;
// Kept apart so a half-turned notch over one never resizes the other.
let pendingChatZoomAmount = 0;
let zoomFlushHandle: number | null = null;
let zoomFlushUsesAnimationFrame = false;

export function wheelDeltaToZoomAmount(event: Pick<WheelEvent, "deltaY" | "deltaMode">): number {
  if (!Number.isFinite(event.deltaY)) return 0;
  if (event.deltaMode === WHEEL_DELTA_PAGE) return event.deltaY;
  if (event.deltaMode === WHEEL_DELTA_LINE) return event.deltaY / 3;
  return event.deltaY / 100;
}

function stepChatFontSize(delta: number): void {
  const { chatFontSize, uiDensity, uiFontScale, setChatFontSize } = useThemeStore.getState();
  const shown = conversationTextSize(chatFontSize, uiDensity, uiFontScale);
  const next = normalizeChatFontSize(shown + delta) ?? shown;
  // A turn against a limit must not record a size nobody chose.
  if (next !== shown) setChatFontSize(next);
}

function flushFontZoom(): void {
  zoomFlushHandle = null;
  const steps = Math.trunc(pendingZoomAmount);
  if (steps !== 0) {
    pendingZoomAmount -= steps;
    useThemeStore.getState().adjustFontSize(-steps);
  }
  flushChatZoom();
}

function flushChatZoom(): void {
  const steps = Math.trunc(pendingChatZoomAmount);
  if (steps === 0) return;
  pendingChatZoomAmount -= steps;
  stepChatFontSize(-steps);
}

function queueFontZoom(amount: number, conversation = false): void {
  if (isScreenDocked() || !Number.isFinite(amount) || amount === 0) return;
  if (conversation) {
    // Notches turned past a limit are spent there, not owed to the way back.
    if (amount * pendingChatZoomAmount < 0) flushChatZoom();
    pendingChatZoomAmount += amount;
  } else pendingZoomAmount += amount;
  if (zoomFlushHandle !== null) return;
  if (typeof requestAnimationFrame === "function") {
    zoomFlushUsesAnimationFrame = true;
    zoomFlushHandle = requestAnimationFrame(flushFontZoom);
  } else {
    zoomFlushUsesAnimationFrame = false;
    zoomFlushHandle = globalThis.setTimeout(flushFontZoom, 16) as unknown as number;
  }
}

// Ctrl+wheel zooms the terminal font from anywhere in the window, not just over
// a terminal pane: the tab strip, the sidebar and the settings dialog all count.
// This runs in the capture phase on window, so it lands before the per-pane
// handler in attachTerminalWheelScroll and before the tab strip's own wheel
// translation; stopPropagation keeps exactly one of them from firing.
export function attachGlobalFontZoom(target: Window, options: { conversationOnly?: boolean } = {}): () => void {
  const handleWheel = (event: WheelEvent): void => {
    if (event.defaultPrevented || event.metaKey) return;
    if (!event.ctrlKey || event.shiftKey || event.altKey
      || (typeof document !== "undefined" && document.documentElement.dataset.cmuxGroupingDrag === "1")) return;
    const conversation = !!(event.target as Partial<Element> | null)?.closest?.("[data-conversation-text]");
    // A torn-out window leaves its terminal to the pane's own wheel handler.
    if (options.conversationOnly && !conversation) return;
    event.preventDefault();
    event.stopPropagation();
    queueFontZoom(wheelDeltaToZoomAmount(event), conversation);
  };
  target.addEventListener("wheel", handleWheel, { capture: true, passive: false });
  return () => target.removeEventListener("wheel", handleWheel, { capture: true } as EventListenerOptions);
}

export function resetFontZoomQueueForTests(): void {
  if (zoomFlushHandle !== null) {
    if (zoomFlushUsesAnimationFrame && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(zoomFlushHandle);
    } else {
      globalThis.clearTimeout(zoomFlushHandle);
    }
  }
  pendingZoomAmount = 0;
  pendingChatZoomAmount = 0;
  zoomFlushHandle = null;
  zoomFlushUsesAnimationFrame = false;
}

function wheelDeltaToTerminalLines(event: WheelEvent, rows: number): number {
  const rawDelta = event.deltaY;
  if (rawDelta === 0) return 0;

  const lines = event.deltaMode === WHEEL_DELTA_PAGE
    ? rawDelta * Math.max(1, rows)
    : event.deltaMode === WHEEL_DELTA_LINE
      ? rawDelta
      : rawDelta / 40;
  if (!Number.isFinite(lines) || lines === 0) return 0;

  const direction = Math.sign(lines);
  return direction * Math.max(1, Math.round(Math.abs(lines)));
}

type TerminalSize = Pick<Terminal, "cols" | "rows">;
type GridRect = Pick<DOMRect, "left" | "top" | "width" | "height">;
type MousePoint = Pick<MouseEvent, "clientX" | "clientY">;

function gridRow(rows: number, rect: GridRect, event: MousePoint): number {
  return Math.min(rows - 1, Math.max(0, Math.floor((event.clientY - rect.top) * rows / rect.height)));
}

function sgrMouseCell({ cols, rows }: TerminalSize, rect: GridRect, event: MousePoint): string | null {
  if (cols <= 0 || rows <= 0 || rect.width <= 0 || rect.height <= 0) return null;
  // Multiply first: (290 / 1000) * 100 rounds below 29 at the cell boundary.
  const col = Math.min(cols, Math.max(1, Math.floor((event.clientX - rect.left) * cols / rect.width) + 1));
  const row = gridRow(rows, rect, event) + 1;
  return `${col};${row}`;
}

function wheelEventToSgrMouseReport(currentTerm: Terminal, event: WheelEvent, lines: number): string | null {
  const element = currentTerm.element;
  if (!element) return null;
  const cell = sgrMouseCell(currentTerm, element.getBoundingClientRect(), event);
  if (!cell) return null;
  const baseButton = event.deltaY < 0 ? 64 : 65;
  const button = baseButton + (event.shiftKey ? 4 : 0) + (event.altKey ? 8 : 0) + (event.ctrlKey ? 16 : 0);
  const repeats = Math.min(12, Math.max(1, Math.abs(lines)));
  return `\x1b[<${button};${cell}M`.repeat(repeats);
}

export function shouldForwardWheelToApplication(
  activeBufferType: "normal" | "alternate",
  mouseReportingEnabled: boolean,
  forceMouseReport: boolean,
  shiftKey: boolean,
): boolean {
  if (shiftKey) return false;
  return activeBufferType === "alternate" && (mouseReportingEnabled || forceMouseReport);
}

export interface TerminalHistoryWheelAdmission {
  wheel: (event: WheelEvent, term: Terminal, interaction: { composing: boolean; dragging: boolean }) => boolean;
  boundary: (term: Terminal, interaction: { composing: boolean; dragging: boolean }) => boolean;
  composing: () => boolean;
  onDragging: (dragging: boolean) => void;
}
export function isXtermVerticalScrollbarTarget(target: EventTarget | null, container: HTMLElement): boolean {
  return target instanceof Element && container.contains(target) && !!target.closest(".xterm-scrollable-element > .scrollbar.vertical");
}
export function attachTerminalWheelScroll(container: HTMLElement, currentTerm: Terminal, sessionId: string, forceMouseReport: boolean, history?: TerminalHistoryWheelAdmission): () => void {
  let dragging = false;
  let scrollbar: { id: number; y: number } | null = null;
  let boundaryFrame: number | null = null;
  const handleWheel = (event: WheelEvent): void => {
    if (event.defaultPrevented || event.metaKey) return;
    if (event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      // Plain Ctrl+wheel is global font zoom instead of a Ctrl-modified SGR
      // report. Ctrl+Shift remains reserved for local terminal history.
      queueFontZoom(wheelDeltaToZoomAmount(event));
      return;
    }
    const lines = wheelDeltaToTerminalLines(event, currentTerm.rows);
    if (lines === 0) return;
    // Arbitration precedes both local scrolling and every SGR/PTY write.
    if (history?.wheel(event, currentTerm, { composing: history.composing(), dragging })) {
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const mouseReportingEnabled = terminalMouseReportModeBySession.has(sessionId)
      && terminalSgrMouseReportBySession.has(sessionId);
    if (shouldForwardWheelToApplication(
      currentTerm.buffer.active.type,
      mouseReportingEnabled,
      forceMouseReport,
      event.shiftKey,
    )) {
      const report = wheelEventToSgrMouseReport(currentTerm, event, lines);
      if (report) {
        chunkedWrite(sessionId, report);
        return;
      }
    }
    bumpPaintStat("scroll");
    currentTerm.scrollLines(lines);
  };

  const pointerDown = (event: PointerEvent): void => {
    dragging = true; history?.onDragging(true);
    scrollbar = event.isTrusted && event.button === 0 && isXtermVerticalScrollbarTarget(event.target, container) ? { id: event.pointerId, y: event.clientY } : null;
  };
  const pointerUp = (event: PointerEvent): void => {
    const gesture = scrollbar; dragging = false; scrollbar = null; history?.onDragging(false);
    if (!event.isTrusted || !gesture || gesture.id !== event.pointerId || event.clientY >= gesture.y || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
    boundaryFrame = requestAnimationFrame(() => { boundaryFrame = null; history?.boundary(currentTerm, { composing: history.composing(), dragging: false }); });
  };
  const pointerCancel = (): void => { dragging = false; scrollbar = null; history?.onDragging(false); };
  container.addEventListener("wheel", handleWheel, { capture: true, passive: false });
  if (history) {
    container.addEventListener("pointerdown", pointerDown, true);
    window.addEventListener("pointerup", pointerUp, true); window.addEventListener("pointercancel", pointerCancel, true);
  }
  return () => {
    container.removeEventListener("wheel", handleWheel, { capture: true });
    if (history) {
      container.removeEventListener("pointerdown", pointerDown, true);
      window.removeEventListener("pointerup", pointerUp, true); window.removeEventListener("pointercancel", pointerCancel, true);
      if (boundaryFrame !== null) cancelAnimationFrame(boundaryFrame); pointerCancel();
    }
  };
}

const MAX_CLICK_DISTANCE_PX = 4;

type ClickModifiers = Pick<MouseEvent, "shiftKey" | "ctrlKey" | "altKey" | "metaKey">;

function isPlainClickMotion(event: ClickModifiers, distance: number): boolean {
  return distance <= MAX_CLICK_DISTANCE_PX && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
}

interface TerminalClick {
  activeBufferType: "normal" | "alternate";
  mouseReportingEnabled: boolean;
  sgrEnabled: boolean;
  event: ClickModifiers & Pick<PointerEvent, "pointerType" | "isPrimary" | "button">;
  distance: number;
  hasSelection: boolean;
  onLink: boolean;
  insideGrid: boolean;
}

export function shouldForwardClickToApplication(click: TerminalClick): boolean {
  const { event } = click;
  return click.activeBufferType === "alternate" && click.mouseReportingEnabled && click.sgrEnabled
    && event.pointerType === "mouse" && event.isPrimary && event.button === 0
    && isPlainClickMotion(event, click.distance) && !click.hasSelection && !click.onLink && click.insideGrid;
}

export function clickToSgrMouseReport(size: TerminalSize, rect: GridRect, event: MousePoint): string | null {
  const cell = sgrMouseCell(size, rect, event);
  return cell ? `\x1b[<0;${cell}M\x1b[<0;${cell}m` : null;
}

// xterm 6 starts its refresh range at the cursor. A write to the top
// from the last row therefore includes every unchanged row in between.
// The packed cells include width, colors and style; joined characters and
// extended attributes (including links) live in two sparse side tables.
interface XtermRow {
  _data: Uint32Array;
  _combined: object;
  _extendedAttrs: object;
  isWrapped: boolean;
}

function bufferRow(buffer: IBuffer, row: number): XtermRow | undefined {
  const view = buffer.getLine?.(buffer.viewportY + row) as { _line?: XtermRow } | undefined;
  const line = view?._line;
  return line?._data instanceof Uint32Array && line._combined && line._extendedAttrs ? line : undefined;
}

function extraCells(line: XtermRow): string {
  return Object.keys(line._combined).length || Object.keys(line._extendedAttrs).length
    ? JSON.stringify([line._combined, line._extendedAttrs]) : "";
}

interface PaintedRow {
  source: XtermRow;
  cells: Uint32Array;
  extra: string;
  wrapped: boolean;
}

export function attachTerminalClick(
  currentTerm: Terminal,
  sessionId: string,
  currentRevision: () => number | null,
  send: (report: string) => void,
): () => void {
  // Listen on the grid, outside the scrollbar, composer and turn chip. Its width
  // excludes the space xterm reserves for the scrollbar when fitting columns.
  const screen = currentTerm.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!screen) return () => {};
  const doc = screen.ownerDocument;
  const view = doc.defaultView;
  let start: { event: PointerEvent; revision: number; mode: ClickMode; rect: GridRect; cols: number; rows: number; row: number } | null = null;

  const cancel = () => {
    if (!start) return;
    start = null;
    doc.removeEventListener("focusin", onFocusIn, true);
  };
  // xterm 6 publishes the rendered range, but only its parser exposes the
  // invalidated range. If that contract changes, leave clicks to xterm.
  type RowRefresh = IEvent<{ start: number; end: number } | undefined>;
  const input = (currentTerm as Terminal & {
    _core?: { _inputHandler?: { onRequestRefreshRows?: RowRefresh } };
  })._core?._inputHandler;
  if (typeof input?.onRequestRefreshRows !== "function") return () => {};
  let painted = new Uint8Array(currentTerm.rows);
  const snapshots: (PaintedRow | undefined)[] = [];
  const isCurrent = (row: number): boolean => {
    if (painted[row]) return true;
    const saved = snapshots[row];
    if (!saved) return false;
    const line = bufferRow(currentTerm.buffer.active, row);
    // A moved line after scrolling is a different target, even with identical text.
    if (line !== saved.source || line.isWrapped !== saved.wrapped || line._data.length !== saved.cells.length) return false;
    for (let i = 0; i < saved.cells.length; i++) if (saved.cells[i] !== line._data[i]) return false;
    return saved.extra === extraCells(line);
  };
  const invalidation = input.onRequestRefreshRows(range => {
    const first = range?.start ?? 0;
    const last = range?.end ?? currentTerm.rows - 1;
    if (!range) snapshots.length = 0; // buffer switch or forced refresh
    painted.fill(0, first, last + 1);
    if (start && first <= start.row && start.row <= last && !isCurrent(start.row)) cancel();
  });
  const render = currentTerm.onRender(({ start, end }) => {
    // Bulk-copy only refreshed TUI rows. We compare cells only for a click.
    const buffer = currentTerm.buffer.active;
    if (buffer.type !== "alternate" || !hasTerminalClickMode(sessionId)) snapshots.length = 0;
    else for (let row = start; row <= end; row++) {
      if (painted[row]) continue;
      const source = bufferRow(buffer, row);
      if (!source) { snapshots[row] = undefined; continue; }
      const prior = snapshots[row]?.cells;
      const cells = prior?.length === source._data.length ? prior : new Uint32Array(source._data.length);
      cells.set(source._data);
      snapshots[row] = { source, cells, extra: extraCells(source), wrapped: source.isWrapped };
    }
    painted.fill(1, start, end + 1);
  });

  const onFocusIn = (event: FocusEvent) => {
    if (!(event.target instanceof Node) || !currentTerm.element?.contains(event.target)) cancel();
  };
  const distance = (a: MousePoint, b: MousePoint) => Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
  const hasSelection = () => {
    const selection = screen.ownerDocument.getSelection();
    return currentTerm.hasSelection() || !!(selection && !selection.isCollapsed && selection.containsNode(screen, true));
  };
  const clickGrid = (event: PointerEvent, mode: ClickMode, down?: PointerEvent): GridRect | null => {
    const target = event.target;
    if (event.defaultPrevented || !(target instanceof Element)
      || target.closest(".scrollbar, .composition-view, button, [inert]")) return null;
    const rect = screen.getBoundingClientRect();
    const eligible = shouldForwardClickToApplication({
      activeBufferType: currentTerm.buffer.active.type,
      mouseReportingEnabled: mode.tracking !== undefined && mode.tracking !== "9",
      sgrEnabled: mode.encoding === "1006",
      event,
      distance: down ? distance(down, event) : 0,
      // A plain mousedown may clear an old selection. Only a selection during this gesture counts.
      hasSelection: !!down && hasSelection(),
      // xterm's linkifier marks the screen while the pointer is over a link.
      onLink: !!target.closest(".xterm-cursor-pointer, .xterm-hover, a"),
      insideGrid: event.clientX >= rect.left && event.clientX < rect.right
        && event.clientY >= rect.top && event.clientY < rect.bottom,
    });
    return eligible ? rect : null;
  };
  const pointerDown = (event: PointerEvent) => {
    cancel();
    const mode = clickModes.get(sessionId);
    if (!mode?.continuity) return;
    // Sample before xterm's mousedown can move focus out of another control.
    const active = doc.activeElement;
    if (active && active !== doc.body && active !== doc.documentElement && !currentTerm.element?.contains(active)) return;
    const revision = currentRevision();
    if (revision === null) return;
    const rect = clickGrid(event, mode);
    if (!rect) return;
    const row = gridRow(currentTerm.rows, rect, event);
    if (!isCurrent(row)) return;
    start = { event, revision, mode, rect, cols: currentTerm.cols, rows: currentTerm.rows, row };
    doc.addEventListener("focusin", onFocusIn, true);
  };
  const pointerMove = (event: PointerEvent) => {
    if (!start || event.pointerId !== start.event.pointerId) return;
    // A drag that returns to its starting cell is still a drag.
    if (event.buttons !== 1 || !isPlainClickMotion(event, distance(start.event, event)) || hasSelection()) cancel();
  };
  const pointerUp = (event: PointerEvent) => {
    const down = start;
    cancel();
    if (!down || down.event.pointerId !== event.pointerId || down.revision !== currentRevision()) return;
    const mode = clickModes.get(sessionId);
    if (!mode || mode.continuity !== down.mode.continuity || mode.tracking !== down.mode.tracking
      || down.cols !== currentTerm.cols || down.rows !== currentTerm.rows) return;
    const rect = clickGrid(event, down.mode, down.event);
    if (!rect || rect.left !== down.rect.left || rect.top !== down.rect.top
      || rect.width !== down.rect.width || rect.height !== down.rect.height) return;
    const upRow = gridRow(currentTerm.rows, rect, event);
    if (!isCurrent(down.row) || (upRow !== down.row && !isCurrent(upRow))) return;
    const report = clickToSgrMouseReport(currentTerm, rect, event);
    if (report) send(report);
  };

  // Observe only. xterm still owns focus, selection and link activation.
  const resize = currentTerm.onResize?.(() => {
    cancel();
    painted = new Uint8Array(currentTerm.rows);
    snapshots.length = 0;
  });
  screen.addEventListener("pointerdown", pointerDown);
  screen.addEventListener("pointermove", pointerMove);
  screen.addEventListener("pointerup", pointerUp);
  screen.addEventListener("pointercancel", cancel);
  screen.addEventListener("pointerleave", cancel);
  view?.addEventListener("blur", cancel);
  return () => {
    cancel();
    invalidation.dispose();
    render.dispose();
    resize?.dispose();
    screen.removeEventListener("pointerdown", pointerDown);
    screen.removeEventListener("pointermove", pointerMove);
    screen.removeEventListener("pointerup", pointerUp);
    screen.removeEventListener("pointercancel", cancel);
    screen.removeEventListener("pointerleave", cancel);
    view?.removeEventListener("blur", cancel);
  };
}
