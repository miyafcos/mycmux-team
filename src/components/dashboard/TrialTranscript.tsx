import { Component, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { findTrialItems, type TrialItem } from "../../lib/agentWireConversation";
import { trialAgentIsAcp, trialAgentIsClaudePort, trialAgentNames, type TrialAgent } from "../../lib/agentWireProduct";
import type { WireHistoryBoundary } from "../../lib/agentWireTypes";
import { combineTrialHistory, projectTrialHistoryWithEnds, type ArchivedItem, type TrialHistoryPage } from "../../lib/trialHistory";
import {
  createTrialFoldCache, foldTrialRows, rememberOpenFolds, shareTrialRows, trialFoldKind, trialFolds, trialItemTurn, trialRowPlace,
  trialRowSaysItself, trialToolDeclined, trialToolFailed, trialToolLabel, trialToolRunning, type ReplyTiming, type TrialLogRow,
} from "../../lib/trialWorkLog";
import { useTrialShineRef } from "../../lib/trialShine";
import { TrialAnimatedHeight } from "../terminal/TrialAnimatedHeight";
import { TrialLiveText } from "../terminal/TrialLiveText";
import { ReplyElapsed } from "./ReplyElapsed";
import { TrialMarkdown } from "./TrialMarkdown";
import { atTranscriptBottom, useTranscriptScrollIntent } from "./useTranscriptScrollIntent";

export interface TrialTranscriptProps {
  /** The conversation's agent (default Codex): its name heads the replies, and a conversation of Gemini or Grok has no saved history to point to. */
  agent?: TrialAgent;
  items: readonly TrialItem[];
  omitted: boolean;
  history: readonly TrialHistoryPage[];
  historyControl?: HistoryControl;
  acceptedSend?: symbol;
  boundary?: WireHistoryBoundary;
  subscriptionId?: string;
  turning?: boolean;
  waiting?: boolean;
  visible?: boolean;
  activeTurnId?: string | null;
  lastTurn?: { turnId: string; status: string } | null;
  turnEnds?: Readonly<Record<string, string>>;
  /** Only a witnessed start can drive a clock. Completed replies need an observed end as well. */
  turnTimes?: Readonly<Record<string, ReplyTiming>>;
}

const noDurations: ReadonlyMap<string, number> = new Map();

function durationsOf(times: TrialTranscriptProps["turnTimes"]): ReadonlyMap<string, number> {
  if (!times) return noDurations;
  const durations = new Map<string, number>();
  for (const [turn, { start, end, pausedMs = 0 }] of Object.entries(times)) {
    if (start !== undefined && end !== undefined && start >= 0 && pausedMs >= 0 && end >= start + pausedMs
      && [start, end, pausedMs].every(Number.isSafeInteger)) durations.set(turn, end - start - pausedMs);
  }
  return durations;
}

/** What the lines of the log draw with: the turn in progress and the rows that were on the screen at the first drawing. */
interface TrialView {
  agent: TrialAgent;
  turning: boolean;
  activeTurnId: string | null;
  restored: ReadonlySet<string>;
}

interface HistoryControl {
  earlier: boolean;
  disabled: boolean;
  loading?: boolean;
  error?: string;
  read: () => Promise<void> | void;
}

/** One scroll intent per view. A send is a store event shared by the pane and the dashboard. */
function useTrialFollow(list: RefObject<HTMLDivElement | null>, visible: boolean, searching: boolean, acceptedSend?: symbol) {
  const follow = useRef(true);
  const [following, showFollowing] = useState(true);
  const setFollowing = useCallback((next: boolean) => {
    if (follow.current === next) return;
    follow.current = next;
    showFollowing(next);
  }, []);
  const intent = useTranscriptScrollIntent(setFollowing);
  const { rememberPosition } = intent;
  const enabled = visible && !searching;
  const align = useCallback(() => {
    const node = list.current;
    if (!enabled || !node || document.hidden || !node.clientHeight) return;
    if (follow.current && !atTranscriptBottom(node)) node.scrollTop = node.scrollHeight;
    rememberPosition(node);
  }, [enabled, list, rememberPosition]);

  const prepended = useRef(false);
  const keepPosition = useCallback((node: HTMLElement) => {
    prepended.current = true;
    if (!atTranscriptBottom(node)) setFollowing(false);
    rememberPosition(node);
  }, [rememberPosition, setFollowing]);
  const lastSend = useRef(acceptedSend);
  const wasSearching = useRef(searching);
  useLayoutEffect(() => {
    // HistoryScroll has restored the reader's row before this parent layout effect.
    if (!prepended.current && acceptedSend && acceptedSend !== lastSend.current) setFollowing(true);
    // Search can scroll to a hit while intent tracking is off. Sample the position before align moves it.
    else if (wasSearching.current && !searching && list.current) setFollowing(atTranscriptBottom(list.current));
    wasSearching.current = searching;
    lastSend.current = acceptedSend;
    prepended.current = false;
    align();
  });

  useLayoutEffect(() => {
    const node = list.current;
    if (!enabled || !node) return;
    // The composer and approval cards resize the viewport. Markdown, timers and
    // expanding work change the content without necessarily resizing that viewport.
    const size = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(align);
    size?.observe(node);
    const watch = (child: Element) => size?.observe(child, { box: "border-box" });
    for (const child of node.children) watch(child);
    // Only direct children need tracking. Streaming text in a row never re-registers the list.
    const changes = size && new MutationObserver(records => {
      for (const change of records) {
        for (const child of change.removedNodes) if (child instanceof Element) size.unobserve?.(child);
        for (const child of change.addedNodes) if (child instanceof Element) watch(child);
      }
    });
    changes?.observe(node, { childList: true });
    document.addEventListener("visibilitychange", align);
    window.addEventListener("pageshow", align);
    window.addEventListener("resize", align);
    return () => {
      changes?.disconnect();
      size?.disconnect();
      document.removeEventListener("visibilitychange", align);
      window.removeEventListener("pageshow", align);
      window.removeEventListener("resize", align);
    };
  }, [align, enabled, list]);

  return {
    intent: enabled ? intent : undefined,
    follow,
    keepPosition,
    latest: !following && enabled ? () => { setFollowing(true); align(); } : undefined,
  };
}

interface HistoryScrollProps {
  list: RefObject<HTMLDivElement | null>;
  control?: HistoryControl;
  start?: string;
  intent?: ReturnType<typeof useTranscriptScrollIntent>;
  follow: RefObject<boolean>;
  keepPosition: (node: HTMLElement) => void;
  visible: boolean;
  searching: boolean;
  children: ReactNode;
}

interface ReadingPosition {
  row?: HTMLElement;
  offset: number;
  height: number;
  top: number;
}

// Capture just before the DOM changes, not when the read starts. The reader may have
// scrolled in the meantime, and a live reply can grow at the other end of the list.
class HistoryScroll extends Component<HistoryScrollProps, unknown, ReadingPosition | null> {
  private pending = false;

  getSnapshotBeforeUpdate(previous: HistoryScrollProps): ReadingPosition | null {
    const { list, start, follow, searching } = this.props;
    const node = list.current;
    // A hidden view can fall behind without the reader scrolling up. A search hit still needs its anchor.
    if (!node || (follow.current && !searching)) return null;
    const prepend = previous.start && start && BigInt(start) < BigInt(previous.start);
    // A disconnect can insert the history controls above a live row.
    // Pin that row while reading, even before the first saved page arrives.
    const changed = previous.start !== start || previous.control?.loading !== this.props.control?.loading
      || previous.control?.earlier !== this.props.control?.earlier || previous.control?.error !== this.props.control?.error;
    if (!prepend && (!changed || !node.clientHeight || atTranscriptBottom(node))) return null;
    const viewport = node.getBoundingClientRect();
    const position = { height: node.scrollHeight, top: node.scrollTop };
    for (const child of node.children) {
      if (!(child instanceof HTMLElement) || !child.matches("article, .trial-turn")) continue;
      const rect = child.getBoundingClientRect();
      if (rect.bottom > viewport.top && rect.top < viewport.bottom) {
        return { ...position, row: child, offset: rect.top - viewport.top };
      }
    }
    return { ...position, offset: 0 };
  }

  componentDidUpdate(_previous: HistoryScrollProps, _state: unknown, before?: ReadingPosition | null) {
    const node = this.props.list.current;
    if (node && before) {
      if (before.row && node.contains(before.row)) {
        const offset = before.row.getBoundingClientRect().top - node.getBoundingClientRect().top;
        node.scrollTop += offset - before.offset;
      } else {
        node.scrollTop = before.top + node.scrollHeight - before.height;
      }
      this.props.keepPosition(node);
    }
  }

  private read = async () => {
    const { control, visible } = this.props;
    if (!visible || !control || control.disabled || control.loading || this.pending) return;
    this.pending = true;
    try {
      const operation = control.read();
      if (operation) await operation;
    } finally {
      this.pending = false;
    }
  };

  private atTop = (node: HTMLElement) => {
    const { control, searching } = this.props;
    if (node.scrollTop <= 0 && control?.earlier && !control.error && !searching) void this.read();
  };

  render() {
    const { list, control, children, intent } = this.props;
    return <div className="trial-conversation__scroll" ref={list} tabIndex={0} aria-label="会話の本文"
      {...intent?.inputProps}
      onScroll={event => {
        if (document.hidden) return;
        intent?.readScroll(event.currentTarget);
        this.atTop(event.currentTarget);
      }}
      onWheel={event => {
        intent?.inputProps.onWheel(event);
        if (!event.ctrlKey && !event.defaultPrevented && event.deltaY < 0) this.atTop(event.currentTarget);
      }}>
      {control && (control.loading || control.error || control.earlier) && <div className="trial-conversation__history">
        {control.loading ? <span role="status">会話を読み込んでいます…</span> : <>
          {control.error && <span role="alert" className="trial-conversation__error">{control.error}</span>}
          <button type="button" disabled={control.disabled} onClick={() => void this.read()}>
            {control.error ? "もう一度読む" : "前の会話を読む"}
          </button>
        </>}
      </div>}
      {children}
    </div>;
  }
}

export function TrialTranscript({
  agent = "codex", items, omitted, history, historyControl, boundary, subscriptionId, turning = false, waiting = false, visible = true,
  activeTurnId = null, lastTurn = null, turnEnds: liveEnds, turnTimes, acceptedSend,
}: TrialTranscriptProps) {
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const { intent, follow, keepPosition, latest } = useTrialFollow(list, visible, !!query.trim(), acceptedSend);
  const previousSaved = useRef<readonly ArchivedItem[]>([]);
  const projected = useMemo(() => {
    const next = projectTrialHistoryWithEnds(history, previousSaved.current);
    previousSaved.current = next.items;
    return next;
  }, [history]);
  const saved = projected.items;
  // How the turns ended: what the saved history says is the base, the last turn the conversation reports is next,
  // and the view's own table wins (F1A2-10). This is independent of the clock's timestamps.
  const turnEnds = useMemo(() => ({ ...projected.turnEnds, ...(lastTurn ? { [lastTurn.turnId]: lastTurn.status } : {}), ...liveEnds }),
    [lastTurn, liveEnds, projected.turnEnds]);
  const rows = useMemo(() => combineTrialHistory(saved, items, boundary, subscriptionId, omitted), [boundary, items, omitted, saved, subscriptionId]);
  const matches = useMemo(() => findTrialItems(rows, query), [rows, query]);
  const hit = matches[Math.min(position, matches.length - 1)];
  // The live clock knows about waits the saved record may not have witnessed.
  const times = useMemo(() => saved.length ? { ...projected.turnTimes, ...turnTimes } : turnTimes,
    [projected.turnTimes, saved.length, turnTimes]);
  const durations = useMemo(() => durationsOf(times), [times]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const previousFold = useRef<readonly TrialLogRow[]>([]);
  const foldCache = useRef(createTrialFoldCache());
  const openFolds = useRef<ReadonlyMap<string, readonly string[]>>(new Map());
  // What the reader did with a fold, opened or closed: its id, which the fold takes along while it keeps the rows (F1A3-14).
  const hand = useMemo(() => new Set([...open, ...closed]), [closed, open]);
  const folded = useMemo(() => {
    const next = shareTrialRows(previousFold.current, foldTrialRows(rows, { activeTurnId, turning, waiting, turnEnds, lastTurn, durations, open, closed,
      reveal: hit, inherit: openFolds.current, cache: foldCache.current }));
    previousFold.current = next;
    openFolds.current = rememberOpenFolds(next, hand, openFolds.current);
    return next;
  }, [activeTurnId, closed, durations, hand, hit, lastTurn, open, rows, turnEnds, turning, waiting]);
  // The rows on the screen when the view was drawn the first time: a message answering then is not faded block by
  // block as if it had just been written (F1A-09). A row that comes later by a status read carries its own count
  // (`restoredBlocks`); one that comes as a notice fades from its first block (F1A2-07).
  const firstRows = useRef<ReadonlySet<string> | null>(null);
  if (firstRows.current === null) firstRows.current = new Set(rows.map(row => row.id));
  const restored = firstRows.current;
  const view = useMemo<TrialView>(() => ({ agent, turning, activeTurnId, restored }), [activeTurnId, agent, restored, turning]);
  // The reader's hand wins: a fold is opened or closed by the line, whatever the search holds open.
  const toggle = useCallback((id: string, wasOpen: boolean) => {
    setOpen(old => {
      const next = new Set(old);
      if (wasOpen) next.delete(id);
      else next.add(id);
      return next;
    });
    setClosed(old => {
      const next = new Set(old);
      if (wasOpen) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const forgetClosed = () => setClosed(old => old.size ? new Set() : old);
  // A fold the reader opened or closed that is built again with other bounds (an earlier page brought a row in front of
  // it) is another id: what the reader did moves to the fold of the same kind that holds its rows, and the old id goes.
  // The fold drawn in between already follows the reader (`inherit`), so nothing flickers (F1A3-14).
  useEffect(() => {
    const present = trialFolds(folded);
    const moves: [string, string | null][] = [];
    const taken = new Set<string>();
    for (const id of hand) {
      if (present.some(mark => mark.id === id)) continue;
      const rowsBefore = openFolds.current.get(id);
      if (!rowsBefore) continue;
      const target = present.find(mark => trialFoldKind(mark.id) === trialFoldKind(id) && mark.rowIds.some(rowId => rowsBefore.includes(rowId)));
      if (!target) continue;
      moves.push([id, hand.has(target.id) || taken.has(target.id) ? null : target.id]);
      taken.add(target.id);
    }
    if (!moves.length) return;
    const move = (set: ReadonlySet<string>) => {
      const next = new Set(set);
      for (const [from, to] of moves) if (next.delete(from) && to) next.add(to);
      return next;
    };
    setOpen(move);
    setClosed(move);
  }, [folded, hand]);
  // The folds that hold the hit: when the hit's row moves into another fold (a tool joins a run) it is a new
  // element, so its detail is opened and its place found again (F1A-15).
  const place = trialRowPlace(folded, hit);
  useEffect(() => {
    if (!hit) return;
    for (const row of list.current?.querySelectorAll<HTMLElement>("[data-trial-item]") ?? []) {
      if (row.dataset.trialItem !== hit) continue;
      const details = row.querySelector("details");
      if (details) details.open = true;
      row.scrollIntoView?.({ block: "nearest" });
      break;
    }
  }, [hit, place, query]);
  return <>
    <div className="trial-conversation__search">
      <input type="search" value={query} placeholder="会話を検索" aria-label="会話を検索"
        onChange={event => { setPosition(0); forgetClosed(); setQuery(event.target.value); }} />
      {query && <span aria-live="polite">{matches.length ? `${Math.min(position + 1, matches.length)} / ${matches.length}` : "該当なし"}</span>}
      {matches.length > 1 && <>
        <button type="button" onClick={() => { forgetClosed(); setPosition((position + matches.length - 1) % matches.length); }}>前へ</button>
        <button type="button" onClick={() => { forgetClosed(); setPosition((position + 1) % matches.length); }}>次へ</button>
      </>}
      {latest && <button type="button" className="trial-conversation__latest" onClick={latest}>最新へ</button>}
    </div>
    <HistoryScroll list={list} control={historyControl} start={history[0]?.start} intent={intent}
      follow={follow} keepPosition={keepPosition} visible={visible} searching={!!query.trim()}>
      {omitted && (trialAgentIsAcp(agent)
        || !historyControl?.error && (!saved.length || !boundary || boundary.subscriptionId !== subscriptionId))
        && <p role="status">会話の一部を表示していません。</p>}
      {folded.map(row => <TrialLogLine key={row.kind === "item" ? row.item.id : row.id} row={row} hit={hit}
        view={view} onToggle={toggle}
        timing={row.kind === "turn" && row.turnId ? times?.[row.turnId] : undefined}
        visible={row.kind === "turn" && row.turnId === activeTurnId ? visible : undefined} />)}
      {!activeTurnId && (waiting || turning) && <div className="trial-turn">
        <span className="trial-reply-time">{waiting ? "返答待ち" : <TrialLiveText text="考え中" />}</span>
      </div>}
    </HistoryScroll>
  </>;
}

/** A message that is answering in the turn in progress: its new blocks fade in (C3f1 step 3, F1A-09). */
function answeringNow(item: TrialItem, view: TrialView): boolean {
  return item.role === "assistant" && !item.complete && view.turning && !!view.activeTurnId && trialItemTurn(item) === view.activeTurnId;
}

// `shown`: the row is in sight, not inside a fold that is closed. A row inside a closed fold does not subscribe the shine:
// only the summary of the fold does (F1A3-23).
function itemRow(item: TrialItem, hit: string | undefined, view: TrialView, shown: boolean) {
  return <TrialRow key={item.id} row={item} agent={view.agent} hit={item.id === hit} shine={shown && trialToolRunning(item, view)}
    streaming={answeringNow(item, view)} restored={view.restored.has(item.id)} restoredBlocks={item.restoredBlocks} />;
}

// A reply owns one disclosure below its last message. Keep the work in the DOM for search,
// but hidden tools must not subscribe to the shine while their parent is closed.
const TrialLogLine = memo(function TrialLogLine({ row, hit, view, onToggle, shown = true, timing, visible }: {
  row: TrialLogRow; hit: string | undefined; view: TrialView; onToggle: (id: string, wasOpen: boolean) => void; shown?: boolean;
  timing?: ReplyTiming; visible?: boolean;
}) {
  const region = useId();
  if (row.kind === "item") return itemRow(row.item, hit, view, shown);
  const inside = shown && row.open;
  const counts = <>
    {row.failed > 0 && <span className="trial-fold__failed">失敗 {row.failed} 件</span>}
    {row.declined > 0 && <span className="trial-fold__declined">許可しなかった操作 {row.declined} 件</span>}
  </>;
  const openButton = {
    type: "button", className: "trial-fold__line", "aria-expanded": row.open, "aria-controls": region,
    onClick: () => onToggle(row.id, row.open),
  } as const;
  if (row.kind === "turn") {
    const thinking = row.label === "考え中";
    const countOnly = row.label === "作業の記録" && row.rows.some(child => child.kind === "item"
      ? "archiveEnd" in child.item : child.kind === "tools" && child.items.some(item => "archiveEnd" in item));
    const label = <span className="trial-reply-time">
      {thinking ? <TrialLiveText text={row.label} /> : countOnly ? "作業 " + row.count + " 件" : row.label}
      {(thinking || row.label === "かかった時間") && <ReplyElapsed timing={timing} visible={visible} />}
    </span>;
    if (!row.count) return <div className="trial-turn">{label}</div>;
    return <div className="trial-turn" data-trial-fold={row.id}>
      <button {...openButton}>{label}</button>
      {/* A failure shows also while the record is closed. */}
      {!row.open && row.failed > 0 && <span className="trial-fold__failed">失敗 {row.failed} 件</span>}
      <TrialAnimatedHeight>
        <div id={region} className="trial-fold__rows" hidden={!row.open}>
          <div className="trial-reply-counts"><span className="trial-fold__count">作業 {row.count} 件</span>{counts}</div>
          {row.rows.map(child => <TrialLogLine key={child.kind === "item" ? child.item.id : child.id} row={child} hit={hit}
            view={view} onToggle={onToggle} shown={inside} />)}
        </div>
      </TrialAnimatedHeight>
    </div>;
  }
  return <div className="trial-work" data-trial-fold={row.id}>
    <button {...openButton}>
      {row.live ? <>{shown ? <TrialLiveText text={trialToolLabel(row.live)} /> : <span>{trialToolLabel(row.live)}</span>}
        <span className="trial-fold__count">{row.items.length} 件</span></>
        : <><span className="trial-fold__summary">{row.summary}</span>
          {row.target && <span className="trial-fold__target"> · {row.target}</span>}</>}
      {counts}
    </button>
    <TrialAnimatedHeight>
      <div id={region} className="trial-fold__rows" hidden={!row.open}>
        {row.items.map(item => itemRow(item, hit, view, inside))}
      </div>
    </TrialAnimatedHeight>
  </div>;
});

// The label of a tool that is running. Only this part reads whether the view may play its shine, so a change of
// that value draws the rows that shine and no other (C3f1 stage review, round 2, F1B2-02).
function ShineLabel({ row }: { row: TrialItem }) {
  const shineRef = useTrialShineRef();
  return <span className="trial-live-shine" ref={shineRef}>{trialToolLabel(row)}</span>;
}
const shiningLabel = (row: TrialItem) => <ShineLabel row={row} />;

// C3f1 step 2 (DESIGN-C3 §8.1): a notice replaces only its own item (`putItem` keeps the others, and
// the saved history keeps its rows), so a row whose item and search hit are the same is not drawn again.
const TrialRow = memo(function TrialRow({ row, agent, hit, shine, streaming, restored, restoredBlocks }: {
  row: TrialItem; agent: TrialAgent; hit: boolean; shine: boolean; streaming: boolean; restored: boolean; restoredBlocks?: number;
}) {
  return <article data-trial-item={row.id} data-search-hit={hit} data-trial-role={row.role}>
    {row.role === "error" ? <>
      <h3 className="trial-role">エラー</h3>
      <pre>{row.text}</pre>
    </> : row.role === "information" ? <pre>{row.text}</pre> : row.role === "detail" ? <details>
      <summary>{shine ? shiningLabel(row) : trialToolLabel(row)} {trialToolDeclined(row) ? "許可しませんでした"
        : row.complete && !trialRowSaysItself(row) ? trialToolFailed(row) ? "失敗" : "完了" : ""}</summary>
      {row.details.length > 0 && <pre>{row.details.join("\n")}</pre>}
      {row.text && <pre>{row.text}</pre>}
    </details> : <>
      <h3 className="trial-role">{row.role === "user" ? "あなた" : trialAgentNames[agent]}</h3>
      <TrialMarkdown text={row.text} streaming={streaming} restored={restored} restoredBlocks={restoredBlocks} />
      {trialAgentIsClaudePort(agent) && row.role === "user" && row.cancelled && <p>取り消しました</p>}
    </>}
    {row.truncated && <p>項目の途中まで表示しています。</p>}
  </article>;
});
