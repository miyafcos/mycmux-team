import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { jumpToPaneTab } from "../../lib/jumpToPaneTab";
import { type LiveTailFact } from "../../lib/liveTail/facts";
import { liveTailStateLine } from "../../lib/liveTail/stateLine";
import { isAutomaticNameTarget } from "../../lib/autoNameOwnership";
import { autoNameDescription } from "../../lib/autoNameStatus";
import { useAutoNameRuntimeStore } from "../../stores/autoNameRuntimeStore";
import { getTabDisplayLabel } from "../../lib/tabDisplayLabel";
import { acquireLiveTailConsumer, liveTailAttentionChanged, liveTailTargetsForView, useLiveTailStore, type LiveTailEntry, type LiveTailTarget } from "../../stores/liveTailStore";
import { useSessionAttentionStore } from "../../stores/sessionAttentionStore";
import { trustedLiveTailSeat } from "../../lib/liveTail/status";
import { ptyReadRevision, subscribePtyReads } from "../../lib/ptyReadGeneration";
import { seatWords } from "../../lib/seatPresentation";
import type { Seat } from "../../lib/seat";
import { connectLiveBriefStore } from "../../stores/liveBriefStore";
import { setLiveTailRowVisible } from "../../lib/liveTail/rowVisibility";
import { useThemeStore } from "../../stores/themeStore";
import type { PaneMetadata, PaneVolatileMetadata } from "../../stores/paneMetadataStore";
import type { PaneTab, Workspace } from "../../types";
import { AgentKindIcon } from "../icons/AgentIcons";
import TabNameText from "../common/TabNameText";
import { shownName } from "../../lib/autoNameOwnership";
import { buildLiveTailThemeVars } from "./themeVars";
import { applyThemeTweaks } from "../../lib/themeTweaks";
import "./LiveTailList.css";

interface LiveTailListProps {
  workspace: Workspace;
  targets: readonly LiveTailTarget[];
  entries: Readonly<Record<string, LiveTailEntry>>;
  metadataBySession?: Record<string, PaneMetadata | undefined>;
  volatileMetadataBySession?: Record<string, PaneVolatileMetadata | undefined>;
}

type ConnectedListProps = Omit<LiveTailListProps, "targets" | "entries">;

/** Fit a verbatim prefix and suffix using the rendered font's pixel widths. */
export function fitLiveTailLine(text: string, availablePx: number, measure: (text: string) => number): string {
  if (availablePx <= 0) return "";
  if (measure(text) <= availablePx) return text;
  const ellipsis = "…";
  if (measure(ellipsis) > availablePx) return "";
  const preferred = /(\s\([^()\n]*\)|\s[·•]\s(?:\d+h\s*)?(?:\d+m\s*)?\d+s)\s*$/.exec(text)?.[0];
  const lastNumber = [...text.matchAll(/\d[\d.,]*(?:[km])?/g)].pop();
  let suffix = preferred ?? (lastNumber ? text.slice(lastNumber.index) : Array.from(text).slice(-6).join(""));
  const suffixChars = Array.from(suffix);
  while (suffixChars.length && measure(ellipsis + suffixChars.join("")) > availablePx) suffixChars.shift();
  suffix = suffixChars.join("");
  const body = Array.from(text.slice(0, text.length - suffix.length));
  let low = 0, high = body.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (measure(body.slice(0, middle).join("") + ellipsis + suffix) <= availablePx) low = middle;
    else high = middle - 1;
  }
  // Kerning can make widths non-monotonic; the returned width still has to fit.
  while (low && measure(body.slice(0, low).join("") + ellipsis + suffix) > availablePx) low -= 1;
  return body.slice(0, low).join("") + ellipsis + suffix;
}

function useFittedLine(text: string, fontFamily: string, fontScale: number) {
  const ref = useRef<HTMLSpanElement>(null);
  const [fitted, setFitted] = useState(text);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    let active = true;
    let context: CanvasRenderingContext2D | null | undefined;
    const fit = () => {
      if (!active) return;
      const width = element.getBoundingClientRect().width;
      if (width <= 0) { setFitted(text); return; }
      context ??= document.createElement("canvas").getContext("2d");
      if (!context) return;
      const style = getComputedStyle(element);
      context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const spacing = Number.parseFloat(style.letterSpacing) || 0;
      const measure = (value: string) => context!.measureText(value).width + Math.max(0, Array.from(value).length - 1) * spacing;
      setFitted(fitLiveTailLine(text, Math.max(0, width - 0.5), measure));
    };
    fit();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(fit);
    observer?.observe(element);
    window.addEventListener("resize", fit);
    void document.fonts?.ready.then(fit);
    return () => {
      active = false;
      observer?.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [text, fontFamily, fontScale]);
  return { ref, fitted };
}

/** This component owns the sidebar's one demand lease, even when kept mounted.
 * `tailEnabled` is the user's "show last lines in the sidebar" setting: while
 * it is off no screen is read at all. The brief connection below is separate
 * (event driven, also feeds naming) and follows only the sidebar being open. */
export function LiveTailSidebarConsumer({ open, tailEnabled = true }: { open: boolean; tailEnabled?: boolean }) {
  useEffect(() => {
    let releaseTail: (() => void) | undefined;
    let releaseBrief: (() => void) | undefined;
    const release = () => {
      releaseTail?.(); releaseTail = undefined;
      releaseBrief?.(); releaseBrief = undefined;
    };
    const sync = () => {
      if (!open || document.visibilityState === "hidden") { release(); return; }
      if (tailEnabled && !releaseTail) releaseTail = acquireLiveTailConsumer("sidebar");
      else if (!tailEnabled && releaseTail) { releaseTail(); releaseTail = undefined; }
      if (!releaseBrief) releaseBrief = connectLiveBriefStore();
    };
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => { document.removeEventListener("visibilitychange", sync); release(); };
  }, [open, tailEnabled]);
  return null;
}

export function WorkspaceLiveTailList(props: ConnectedListProps) {
  const targets = useLiveTailStore(state => state.targets);
  const entries = useLiveTailStore(state => state.entries);
  return <LiveTailList {...props} targets={targets} entries={entries} />;
}

interface TailRowInput {
  workspaceId: string;
  paneId: string;
  tab: PaneTab;
  target: LiveTailTarget;
  entry?: LiveTailEntry;
  fact: LiveTailFact;
  name: string;
  /** The workspace's name; a project it already says is left off the row. */
  heading: string;
  child: boolean;
  compact?: boolean;
}

type TailRowVisual = Readonly<{
  workspaceId: string;
  paneId: string;
  tabId: string;
  sessionId: string;
  agentKind: LiveTailTarget["agentKind"];
  name: string;
  heading: string;
  child: boolean;
  fact: Readonly<LiveTailFact>;
  summary: string;
  rows: readonly string[];
  progressAt: number | null;
  previousScreen: boolean;
  seat?: Seat;
}>;

interface TailRowProps {
  readonly visual: TailRowVisual;
  readonly tab: PaneTab;
  readonly colors: CSSProperties;
}

/** Snapshot every row/popup/effect input; do not retain mutable entry history. */
function projectTailRow({ workspaceId, paneId, tab, target, entry, fact, name, heading, child, compact = false }: TailRowInput): TailRowVisual {
  const previousScreen = liveTailAttentionChanged(target, entry);
  const crop = entry?.evidence.observation.crop;
  const readable = crop?.readable && fact.kind !== "unreadable";
  const summary = readable && !compact && (fact.kind !== "idle" || previousScreen)
    ? (crop.tool || crop.state === "error" ? crop.rows[0] : crop.marker ?? crop.rows[crop.rows.length - 1]) ?? ""
    : "";
  return {
    workspaceId, paneId, tabId: tab.id, sessionId: target.sessionId, agentKind: target.agentKind, name, heading, child,
    fact: { ...fact }, summary, rows: readable ? crop.rows.slice(-3) : [],
    progressAt: entry?.evidence.lastProgressAt ?? null, previousScreen,
  };
}

function sameScalarFields<T extends object>(a: T, b: T): boolean {
  const keys = Object.keys(a) as Array<keyof T>;
  return keys.length === Object.keys(b).length && keys.every(key => Object.is(a[key], b[key]));
}

function sameRowPresentation(a: TailRowProps, b: TailRowProps): boolean {
  // Jump closures and theme variables are explicit inputs. The comparator
  // reads only immutable snapshots, never the current external stores.
  if (a.tab !== b.tab || a.colors !== b.colors) return false;
  const previous = a.visual, next = b.visual;
  if (!sameScalarFields(previous.fact, next.fact) || previous.rows.length !== next.rows.length
    || !previous.rows.every((row, index) => row === next.rows[index])) return false;
  const keys = Object.keys(previous) as Array<keyof TailRowVisual>;
  return keys.length === Object.keys(next).length
    && keys.every(key => key === "fact" || key === "rows" || Object.is(previous[key], next[key]));
}

function TailRow({ visual, tab, colors }: TailRowProps) {
  const { workspaceId, paneId, tabId, agentKind, fact, name, heading, child,
    summary, rows, progressAt, previousScreen } = visual;
  const meaning = useAutoNameRuntimeStore(state => state.meanings.get(tabId));
  const automatic = isAutomaticNameTarget(tab);
  const namingHint = automatic ? autoNameDescription(meaning) : undefined;
  const fontFamily = useThemeStore(state => state.fontFamily);
  const fontScale = useThemeStore(state => state.uiFontScale);
  const { ref: lineRef, fitted } = useFittedLine(summary, fontFamily, fontScale);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [portal, setPortal] = useState<HTMLElement | null>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [now, setNow] = useState(Date.now);
  const [flashAt, setFlashAt] = useState<number | null>(null);
  const previousProgress = useRef(progressAt);
  const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);
  const popupId = useId();
  const open = (hovered || focused) && !dismissed;

  // Report on-screen rows so the sidebar poll reads only what can be seen.
  // Without IntersectionObserver (tests) every mounted row counts as visible.
  useEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    if (typeof IntersectionObserver === "undefined") {
      setLiveTailRowVisible(tabId, true);
      return () => setLiveTailRowVisible(tabId, false);
    }
    const watcher = new IntersectionObserver(records => {
      const last = records[records.length - 1];
      if (last) setLiveTailRowVisible(tabId, last.isIntersecting);
    });
    watcher.observe(anchor);
    return () => { watcher.disconnect(); setLiveTailRowVisible(tabId, false); };
  }, [tabId]);

  useEffect(() => {
    setPortal(anchorRef.current?.closest<HTMLElement>("[data-cmux-themed-root]") ?? document.body);
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const changed = () => setReducedMotion(media?.matches ?? false);
    media?.addEventListener("change", changed);
    return () => { media?.removeEventListener("change", changed); clearTimeout(leaveTimer.current); };
  }, []);

  useEffect(() => {
    const previous = previousProgress.current;
    previousProgress.current = progressAt;
    if (reducedMotion) { setFlashAt(null); return; }
    if (progressAt === null || progressAt <= (previous ?? 0) || fact.kind !== "progress") return;
    setFlashAt(progressAt);
    const timer = setTimeout(() => setFlashAt(null), 1_400);
    return () => clearTimeout(timer);
  }, [progressAt, reducedMotion]);

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !portal) return;
    const place = () => {
      const anchor = anchorRef.current, popup = popupRef.current;
      if (!anchor || !popup) return;
      const rect = anchor.getBoundingClientRect(), size = popup.getBoundingClientRect();
      const right = rect.right + 12;
      const left = right + size.width <= window.innerWidth - 8 ? right : Math.max(8, rect.left - size.width - 12);
      const top = Math.max(8, Math.min(rect.top - 8, window.innerHeight - size.height - 8));
      setPosition(previous => previous.left === left && previous.top === top ? previous : { left, top });
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    if (popupRef.current) observer?.observe(popupRef.current);
    window.addEventListener("resize", place);
    document.addEventListener("scroll", place, true);
    return () => { observer?.disconnect(); window.removeEventListener("resize", place); document.removeEventListener("scroll", place, true); };
  }, [open, portal]);

  const enter = () => { clearTimeout(leaveTimer.current); setDismissed(false); setHovered(true); };
  const leave = () => { leaveTimer.current = setTimeout(() => setHovered(false), 120); };
  const jump = () => jumpToPaneTab({ workspaceId, paneId, tab });
  const stateLine = liveTailStateLine(visual.seat, now);
  const tone = stateLine?.tone ?? "neutral";
  const badge = stateLine?.badge;

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={`live-tail-row${child ? " live-tail-row--child" : ""}`}
        data-live-tail-tab={tabId}
        data-fact={fact.kind}
        data-tone={tone}
        aria-label={name}
        aria-describedby={open ? popupId : undefined}
        onMouseEnter={enter}
        onMouseLeave={leave}
        onFocus={() => { setDismissed(false); setFocused(true); }}
        onBlur={() => { setFocused(false); setHovered(false); }}
        onKeyDown={event => {
          if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); jump(); }
          if (event.key === "Escape") { event.preventDefault(); setDismissed(true); }
        }}
        onClick={event => { event.stopPropagation(); jump(); }}
      >
        {flashAt !== null && !reducedMotion && <span key={flashAt} className="live-tail-flash" data-live-tail-flash aria-hidden="true" />}
        <span className="live-tail-heading">
          {child && <span className="live-tail-tree" aria-hidden="true">└</span>}
          <span className="live-tail-agent" aria-hidden="true"><AgentKindIcon kind={agentKind} size={12} chip={false} /></span>
          <span className="live-tail-name" title={namingHint}><TabNameText tab={tab} label={name} besides={[heading]} /></span>
          {automatic && meaning?.staleSince !== undefined && <span className="live-tail-badge" title={namingHint}>前回</span>}
          {badge && <span className="live-tail-badge">{badge}</span>}
        </span>
        {summary.trim() && <span className="live-tail-summary">
          <span className="live-tail-dot" aria-hidden="true" />
          <span ref={lineRef} className="live-tail-line" style={{ fontFamily }}>{fitted}</span>
        </span>}
      </button>
      {open && portal && createPortal(
        <div
          ref={popupRef}
          id={popupId}
          role="tooltip"
          data-cmux-native-webview-occluder="overlap"
          className="live-tail-popup"
          data-fact={fact.kind}
          data-tone={tone}
          style={{ ...colors, ...position }}
          onMouseEnter={enter}
          onMouseLeave={leave}
          onClick={jump}
        >
          <div className="live-tail-popup-heading"><AgentKindIcon kind={agentKind} size={12} chip={false} /><b>{name}</b></div>
          {rows.length > 0 && <div className={`live-tail-popup-rows${previousScreen ? " live-tail-popup-rows--previous" : ""}`} style={{ fontFamily }}>{rows.map((row, index) => <div key={index}>{row}</div>)}</div>}
          {stateLine && <div className="live-tail-fact">{stateLine.text}</div>}
          {stateLine?.hint && <div className="live-tail-fact">{stateLine.hint}</div>}
        </div>, portal,
      )}
    </>
  );
}

const MemoTailRow = memo(TailRow, sameRowPresentation);

/** Workspace order and names come from the same layout as the pane tab bar. */
export function LiveTailList({ workspace, targets, entries, metadataBySession = {}, volatileMetadataBySession = {} }: LiveTailListProps) {
  useSessionAttentionStore(state => state.attentionBySession);
  useSessionAttentionStore(state => state.seatBySession);
  useSyncExternalStore(subscribePtyReads, ptyReadRevision, ptyReadRevision);
  const baseTheme = useThemeStore(state => state.theme);
  const tweaks = useThemeStore(state => state.themeTweaks);
  const colors = useMemo(() => buildLiveTailThemeVars(applyThemeTweaks(baseTheme, tweaks)), [baseTheme, tweaks]);
  const [expandedWorkspaces, setExpandedWorkspaces] = useState<ReadonlySet<string>>(() => new Set());
  const idleId = useId();
  const expanded = expandedWorkspaces.has(workspace.id);
  const toggleIdle = () => setExpandedWorkspaces(previous => {
    const next = new Set(previous);
    if (next.has(workspace.id)) next.delete(workspace.id);
    else next.add(workspace.id);
    return next;
  });
  const byTab = new Map(liveTailTargetsForView(targets, entries).filter(({ target }) => target.workspaceId === workspace.id)
    .map(view => [view.target.tabId, view]));
  const idleRows: ReactNode[] = [];
  const rows = workspace.panes.flatMap(pane => pane.tabs.flatMap(tab => {
    const view = byTab.get(tab.id);
    if (!view || view.target.paneId !== pane.id || view.target.sessionId !== tab.sessionId) return [];
    const { target, entry, fact } = view;
    const seat = trustedLiveTailSeat(tab.sessionId);
    // A quiet screen can still carry a badge, including a limit that lifts by itself.
    const section = view.inputIdle ? seatWords(seat, Date.now())?.section : undefined;
    const inputIdle = view.inputIdle && section !== "running" && section !== "needsAnswer" && section !== "limit";
    const row = <MemoTailRow key={tab.id} tab={tab} colors={colors} visual={{ seat, ...projectTailRow({
      workspaceId: workspace.id, paneId: pane.id, tab, target, entry, fact, compact: inputIdle,
      name: getTabDisplayLabel(tab, tab.id === pane.activeTabId, metadataBySession, volatileMetadataBySession),
      heading: shownName(workspace.name),
      child: tab.origin?.kind === "agent" && Boolean(tab.origin.parentTabId),
    })}} />;
    if (inputIdle) { idleRows.push(row); return []; }
    return [row];
  }));
  if (!rows.length && !idleRows.length) return null;
  return <div className="live-tail-list" data-live-tail-workspace={workspace.id} style={colors}>
    {rows}
    {idleRows.length > 0 && <>
      <button type="button" className="live-tail-idle" aria-expanded={expanded} aria-controls={idleId}
        onClick={event => { event.stopPropagation(); toggleIdle(); }}
        onKeyDown={event => {
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); toggleIdle(); }
        }}>
        <span aria-hidden="true">{expanded ? "▾" : "▸"}</span> ほか 入力待ち {idleRows.length}
      </button>
      <div id={idleId} hidden={!expanded}>{expanded && idleRows}</div>
    </>}
  </div>;
}
