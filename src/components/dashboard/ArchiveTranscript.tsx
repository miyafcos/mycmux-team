import { ConversationGallery } from "./ConversationGallery";
import { ImageViewer, RecordedThumbnail } from "./AttachmentImages";
import type { RecordedImage } from "../../lib/attachmentPreviews";
import { PASTE_END, visibleUserText, readReceiptText } from "./archiveUserMessage";
import { useComposerStore } from "../../stores/composerStore";
import { ConversationActions, LatestRow, useDashboardSend } from "./DashboardChatNavigation";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { ArrowDownToLine, ArrowUpToLine, ChevronDown, ChevronUp, ExternalLink, FileText, Images, Info, LoaderCircle, RotateCcw, X } from "lucide-react";
import type { ArchiveItem, TranscriptDescriptor } from "../../lib/livebrief";
import { DashboardGlyph, DashboardIconButton, DashboardStatusMark, DashboardUiScope } from "./DashboardUi";
import { dashboardStrings } from "./dashboardStrings";
import { TranscriptHistoryReader, descriptorKey, type HistoryState } from "../../stores/transcriptHistoryStore";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { labelsMatch } from "../terminal/terminalTurnChipState";
import { DashboardLinkedText, type DashboardLinkContext } from "./DashboardLinkedText";
import { tidyToolOutput } from "../../lib/toolOutputTidy";
import { ToolOutputNote, ToolOutputText } from "./ToolOutputText";
import { MarkdownBlock, MarkdownView } from "./MarkdownView";
import { parseMarkdown } from "./markdownModel";
import { useArchiveReplyBodies, type ReplyBody } from "./useArchiveReplyBodies";
import { atTranscriptBottom, useTranscriptScrollIntent } from "./useTranscriptScrollIntent";
import { useTranscriptHistory } from "./useTranscriptHistory";
import { ArchiveHeights, archiveLayout, archiveWindow, anchoredScrollTop, archiveBodyBlocks, indexAt, type ArchiveAnchor } from "./archiveWindow";
import { agentTabStrings } from "../terminal/agentTabStrings";
import { matchesTranscriptQuery, TRANSCRIPT_SEARCH_WAIT_MS } from "../../stores/transcriptSearchStore";
import { useConversationPreparation } from "./conversationPreparation";

const explanations: Record<string,string> = {
  unlinked:"会話の記録はまだ関連付けられていません", recordMissing:"この会話の記録はまだ見つかりません",
  permissionDenied:"この会話の記録を読み取れません", ambiguousSource:"同じ会話の記録が複数あり、開けません",
  identityMismatch:"この会話の記録だと確認できませんでした", sourceChanged:"記録が変更されました。表示中の内容を保持しています",
  cursorExpired:"この位置から続きを読めません。履歴に「もう一度開く」が表示されたら押してください", bindingChanged:"以前の会話を表示しています。新しい発言の表示は停止しています",
  readerBusy:"記録の読み取りが混み合っています。少し待ってからもう一度お試しください", unsupportedAgent:"この種類のエージェントは会話履歴の表示に対応していません",
  locatingRecord:"この会話の記録を探しています", incompleteRecord:"記録の書き込みが終わるのを待っています",
  contextPending:"会話の記録を読み込んでいます", searching:"前の会話を検索しています", targetMissing:"指定した発言は記録に見つかりませんでした",
  searchPaused:"検索を一時停止しました。再試行できます", selectionPaused:"選択を解除すると検索できます",
  ambiguousTarget:"該当する発言が複数あり、移動先を特定できません",
  anchorPaused:"読んでいる位置を保つため、読み込みを止めました。別のページまでスクロールしてから、もう一度お試しください",
};
const explain=(code:string)=>explanations[code]??"会話を読み取れませんでした。再試行できます";
const last=<T,>(items:readonly T[]):T|undefined=>items[items.length-1];

function archiveContentTop(node: HTMLElement): number {
  return node.getBoundingClientRect().top + node.clientTop + (Number.parseFloat(getComputedStyle(node).paddingTop) || 0);
}

export interface ArchiveTranscriptProps {
  descriptor: TranscriptDescriptor | null;
  preparationDeadline?: number | null;
  beforeFirstInstruction?: boolean;
  compact?: boolean;
  /** In-tab layout and grouping; dashboard compact mode keeps its contract. */
  tabPresentation?: boolean;
  navigationTarget?: HTMLElement | null;
  navigationHidden?: boolean;
  visible?: boolean;
  prepared?: TranscriptHistoryReader;
  /** Full-tab loading may display its last readable window; never another binding. */
  retainedState?: HistoryState;
  tabId?: string | null;
  context?: DashboardLinkContext | null;
  targetEventId?: string | null;
  targetEventRequest?: number;
  onUserMessages?: (messages: readonly {text:string;occurredAt:number}[]) => void;
  transcriptSearch?: { query: string; targetId: string | null; generation: number; navigation: number; identity: string | null; snapshotEnd: string | null; sourceGeneration: string | null };
  onSearchNavigation?: (generation: number, navigation: number, pending: boolean, reason?: string | null) => void;
}
export function ArchiveTranscript(props:ArchiveTranscriptProps) {
  const reader=useTranscriptHistory(props.descriptor,props.prepared);
  const dashboard = Boolean(props.compact) && !props.tabPresentation && !props.navigationTarget;
  const preparationActive = useConversationPreparation(props.preparationDeadline);
  return <DashboardUiScope dashboard={Boolean(props.compact)}>{reader ? <ArchiveReaderView reader={reader} {...props} preparationActive={preparationActive}/> : <ArchiveEmpty beforeFirstInstruction={dashboard && props.beforeFirstInstruction} unavailable pending={dashboard && preparationActive} dashboard={dashboard} reason={explain("unlinked")}/>}</DashboardUiScope>;
}

/** A cancelled read still drains on the shared connection. Wait for its
 * consumer loading state before find(fromLatest), without changing latest's
 * existing ordinary-reader contract. The caller owns the deadline. */
function waitForReaderIdle(reader: TranscriptHistoryReader, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const changed = () => {
      if (!signal.aborted && reader.snapshot.loading && reader.snapshot.status !== "closed") return;
      unsubscribe(); signal.removeEventListener("abort", changed); resolve();
    };
    const unsubscribe = reader.subscribe(changed);
    signal.addEventListener("abort", changed, { once: true });
    changed();
  });
}

function ArchiveReaderView({reader,descriptor,preparationActive,beforeFirstInstruction,visible=true,compact=false,tabPresentation=false,navigationTarget=null,navigationHidden=false,tabId,context=null,targetEventId,targetEventRequest=0,onUserMessages,transcriptSearch,onSearchNavigation,retainedState}:ArchiveTranscriptProps&{reader:TranscriptHistoryReader;preparationActive:boolean}) {
  const dashboard = compact && !tabPresentation && !navigationTarget;
  const currentState=useSyncExternalStore(reader.subscribe,reader.getSnapshot,reader.getSnapshot);
  const retaining=!!retainedState && currentState.status==="opening" && !!descriptor
    && descriptorKey(retainedState.descriptor)===descriptorKey(descriptor) && descriptorKey(currentState.descriptor)===descriptorKey(descriptor);
  const state=retaining?retainedState:currentState;
  const claude = state.descriptor.expectedAgentKind === "claude" || state.descriptor.expectedAgentKind === "claude-codex";
  const emptyConversation = dashboard && beforeFirstInstruction && !state.items.length
    && (state.error === "recordMissing" || state.error === "unlinked" || (!state.error && !state.notice && !state.continuation));
  const showBoundaries = !dashboard || state.items.length > 0;
  const preparationReason = !state.error || state.error === "recordMissing" || state.error === "readerBusy";
  const initialReading = !state.error && (!!state.loading || !!state.continuation
    || state.notice === "incompleteRecord" || state.notice === "contextPending" || state.notice === "locatingRecord");
  const preparing = dashboard && !state.items.length && state.status !== "frozen" && state.status !== "closed"
    && preparationReason && (initialReading || (preparationActive && (!state.sourceGeneration || !!state.error)));
  useLayoutEffect(() => {
    if (!onUserMessages || state.status !== "ready" || !descriptor || descriptorKey(descriptor) !== descriptorKey(state.descriptor)) return;
    const rows = state.items.filter(item => item.kind === "user" && item.timestamp !== null);
    const echo = (item: ArchiveItem, text: string) => ({ text, occurredAt: item.timestamp!, occurrenceId: item.occurrenceId, images: item.images });
    const complete = rows.filter(item => !item.bodyRef).map(item => echo(item, item.text));
    if (complete.length) onUserMessages(complete);
    const pending = () => useComposerStore.getState().dashboardOptimisticMessagesBySession[descriptor.ptySessionId];
    if (!pending()?.length) return;
    const abort = new AbortController();
    void (async () => {
      for (const item of rows) {
        if (abort.signal.aborted || !pending()?.length) break;
        if (!item.bodyRef || !pending()?.some(m => m.state !== "failed" && m.createdAt <= item.timestamp!)) continue;
        const used = useComposerStore.getState().dashboardEchoesBySession[descriptor.ptySessionId];
        if (used?.includes(item.occurrenceId)) continue;
        const text = await readReceiptText(reader, item, abort.signal).catch(() => null);
        if (text !== null && !abort.signal.aborted) onUserMessages([echo(item, text)]);
      }
    })();
    return () => abort.abort();
  }, [reader, state.items, state.status, state.descriptor, descriptor, onUserMessages]);
  const log=useRef<HTMLDivElement>(null);
  const heights=useRef(new ArchiveHeights());
  const anchor=useRef<ArchiveAnchor|null>(null);
  const pendingJump=useRef<string|null>(null);
  const logViewport=useRef<{top:number;height:number}|null>(null);
  const [geometry,setGeometry]=useState({top:0,height:600});
  const [measurement,setMeasurement]=useState(0);
  const [body,setBody]=useState<ArchiveItem|null>(null);
  const [viewing, setViewing] = useState<{ images: RecordedImage[]; start: number } | null>(null);
  const openPicture = useCallback((id: string) => {
    const images = reader.snapshot.items.flatMap(item => item.kind === "user"
      ? item.images?.map(image => ({ image, reader, occurrenceId: item.occurrenceId })) ?? [] : []);
    const start = images.findIndex(source => source.image.id === id);
    if (start >= 0) setViewing({ images, start });
  }, [reader]);
  const [gallery, setGallery] = useState(false);
  useEffect(() => { setViewing(null); setGallery(false); }, [reader, state.readerId, state.sourceGeneration]);
  const [showRecords,setShowRecords]=useState(false);
  const [toolReveal,setToolReveal]=useState<{id:string;request:number}|null>(null);
  const [jumpHighlight,setJumpHighlight]=useState<string|null>(null);
  useEffect(()=>{
    if(!toolReveal || !visible) return;
    const motion=window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if(motion?.matches) {setJumpHighlight(null);return;}
    setJumpHighlight(toolReveal.id);
    const timer=setTimeout(()=>setJumpHighlight(null),1600);
    const reduce=()=>{if(motion?.matches)setJumpHighlight(null);};
    motion?.addEventListener?.("change",reduce);
    return ()=>{clearTimeout(timer);motion?.removeEventListener?.("change",reduce);};
  },[toolReveal]);
  useEffect(()=>{
    if(!visible || (!targetEventId&&!transcriptSearch?.targetId)) setJumpHighlight(null);
  },[visible,targetEventId,transcriptSearch?.targetId,state.sourceGeneration]);
  const showItem = useCallback((item: ArchiveItem) => {
    if (item.kind === "source" || item.kind === "diagnostic") return !dashboard && showRecords;
    return !dashboard || (item.kind !== "toolCall" && item.kind !== "toolResult");
  }, [dashboard, showRecords]);
  const recordCount = dashboard ? 0 : state.items.filter(item => item.kind === "source" || item.kind === "diagnostic").length;
  const projection=useMemo(()=>{
    const items = state.items.filter(showItem);
    const rows:ArchiveItem[]=[],groups=new Map<string,ArchiveItem[]>(),heads=new Map<string,string>();
    let group:ArchiveItem[]|null=null;
    let hasLongReply = false;
    for(const item of items) {
      if (item.kind === "assistant" && item.bodyRef) hasLongReply = true;
      if(tabPresentation&&(item.kind==="toolCall"||item.kind==="toolResult")) {
        if(!group) {group=[];rows.push(item);groups.set(item.occurrenceId,group);}
        group.push(item);heads.set(item.occurrenceId,group[0].occurrenceId);
      } else {group=null;rows.push(item);}
    }
    return {rows,groups,heads,hasLongReply};
  },[state.items,showItem,tabPresentation]);
  const displayItems=projection.rows;
  const rowId=useCallback((id:string)=>projection.heads.get(id)??id,[projection]);
  const [arrivals,setArrivals]=useState<ReadonlySet<string>>(()=>new Set());
  const arrivalCursor=useRef<{source:string;end:bigint}|null>(null);
  useEffect(()=>{
    if(!tabPresentation) return;
    if(!visible||state.status!=="ready") {setArrivals(new Set());return;}
    const end=state.items.reduce((max,item)=>BigInt(item.sourceEnd)>max?BigInt(item.sourceEnd):max,0n);
    const source=`${descriptorKey(state.descriptor)}:${state.sourceGeneration}`;
    const previous=arrivalCursor.current;arrivalCursor.current={source,end};
    if(!previous||previous.source!==source||!state.following||!state.reachedFence) return;
    const motion=window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if(motion?.matches) return;
    const ids=state.items.filter(item=>BigInt(item.sourceEnd)>previous.end&&["assistant","toolCall","toolResult"].includes(item.kind)).map(item=>item.occurrenceId);
    if(!ids.length) return;
    setArrivals(new Set(ids));
    const clear=()=>setArrivals(new Set());
    const reduce=()=>{if(motion?.matches)clear();};
    const timer=setTimeout(clear,1500);motion?.addEventListener?.("change",reduce);
    return ()=>{clearTimeout(timer);clear();motion?.removeEventListener?.("change",reduce);};
  },[state.items,state.sourceGeneration,state.status,state.following,state.reachedFence,tabPresentation,visible]);
  const [searching,setSearching]=useState(false);
  const navigation=useRef(0);
  const firstRequest = useRef<number | null>(null);
  useEffect(()=>()=>{navigation.current++;reader.cancelSearch();},[reader]);
  const [selected,setSelected]=useState(false);
  const selectionWindow=useRef<ReturnType<typeof archiveWindow>|null>(null);
  const layout=useMemo(()=>archiveLayout(displayItems,heights.current),[displayItems,measurement]);
  // A replacement page has different rows at the old scroll offset. Pick
  // the destination before mounting Markdown, then refine with measured heights.
  let windowTop = geometry.top;
  if (dashboard && !selected) {
    if (state.following && state.reachedFence) windowTop = Math.max(0, layout[displayItems.length] - geometry.height);
    else if (state.reachedStart && (firstRequest.current === navigation.current
      || pendingJump.current === displayItems[0]?.occurrenceId)) windowTop = 0;
    else if (projection.hasLongReply && anchor.current && !pendingJump.current) {
      // ResizeObserver has new heights before geometry has new coordinates.
      // Mount around the anchored row now, or a growing reply above the
      // viewport can unmount and recreate the paragraph under the cursor.
      windowTop = anchoredScrollTop(anchor.current, displayItems, layout) ?? windowTop;
    }
  }
  const computedWindow=archiveWindow(layout,windowTop,geometry.height,body?96:120);
  const computedWindowRef=useRef(computedWindow);computedWindowRef.current=computedWindow;
  const windowed=selected&&selectionWindow.current?selectionWindow.current:computedWindow;
  const mounted=displayItems.slice(windowed.start,windowed.end);
  const capture = useCallback(() => {
    const node = log.current;
    if (!node) return false;
    const origin = archiveContentTop(node);
    const rows = node.querySelectorAll<HTMLElement>("[data-archive-row]");
    let low = 0, high = rows.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (rows[mid].getBoundingClientRect().bottom <= origin) low = mid + 1;
      else high = mid;
    }
    const row = rows[low], rect = row?.getBoundingClientRect();
    if (!rect || !rect.height || rect.top > origin) return false; // The viewport is in a spacer.
    const id = row.dataset.archiveRow!;
    anchor.current = { id, offset: rect.top - origin };
    reader.setAnchor(id);
    return true;
  }, [reader]);

  // selectionchange is queued. A body can finish between selection and
  // its event, so also sample the range just before replacing the preview.
  const syncSelection = useCallback(() => {
    const selection = window.getSelection(), view = log.current?.parentElement;
    const active = !!selection && !selection.isCollapsed && !!view
      && (view.contains(selection.anchorNode) || view.contains(selection.focusNode)
        || (selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(view)));
    if (active && !selectionWindow.current) selectionWindow.current = computedWindowRef.current;
    if (!active) selectionWindow.current = null;
    reader.setSelection(active);
    setSelected(active);
    return active;
  }, [reader]);
  const { bodyFor, retry, busy } = useArchiveReplyBodies({
    reader, state, log, capture, selected, syncSelection, items: displayItems, start: windowed.start, end: windowed.end,
    enabled: dashboard && projection.hasLongReply && visible && !retaining && state.status === "ready" && !!descriptor
      && (!tabId || tabId === descriptor.tabId) && descriptorKey(descriptor) === descriptorKey(state.descriptor),
  });

  const { rememberPosition, readScroll, inputProps } = useTranscriptScrollIntent(follow => {
    if (!visible || selected || retaining) return;
    const next = follow;
    if (reader.getSnapshot().following === next) return;
    if (!next) capture();
    reader.setFollowing(next);
  });
  useLayoutEffect(() => {
    reader.setDashboardColumn(dashboard);
    return () => reader.setDashboardColumn(false);
  }, [reader, dashboard]);
  useDashboardSend(dashboard && visible && !retaining ? state.descriptor.ptySessionId : null, () => {
    if (selected || reader.snapshot.status !== "ready") return;
    pendingJump.current = null;
    if (reader.snapshot.reachedFence || reader.snapshot.loading) reader.setFollowing(true);
    else void reader.latest();
  });

  const updateGeometry = useCallback((node: HTMLElement) => {
    // Until the first page arrives keep the current rows; clearing follow
    // intent is not a scroll to an intermediate position on the old page.
    if (dashboard && firstRequest.current === navigation.current && !state.reachedStart) return;
    const scrollTop = node.scrollTop, height = node.clientHeight;
    logViewport.current = { top: scrollTop, height };
    const viewport = height || 600;
    // Select rows in the same estimated coordinates as archiveWindow. A DOM
    // offset corrected for a tall mounted row could otherwise unmount that row.
    let top = scrollTop;
    if (reader.getSnapshot().following && state.reachedFence) {
      top = Math.max(0, layout[displayItems.length] - viewport);
    } else if (anchor.current) {
      top = anchoredScrollTop(anchor.current, displayItems, layout) ?? scrollTop;
    }
    setGeometry(old => old.top === top && old.height === viewport ? old : { top, height: viewport });
  }, [reader, dashboard, state.reachedStart, state.reachedFence, displayItems, layout]);
  const pinnedExtent = useRef(0);
  const pinToBottom = useCallback((node: HTMLElement) => {
    pinnedExtent.current = node.scrollHeight;
    if (!atTranscriptBottom(node)) node.scrollTop = node.scrollHeight;
    rememberPosition(node);
  }, [rememberPosition]);
  const restoreAnchor = useCallback((node: HTMLElement) => {
    const saved = anchor.current;
    if (!saved) { capture(); return; }
    saved.id = rowId(saved.id);
    const row = Array.from(node.children).find(child => (child as HTMLElement).dataset.archiveRow === saved.id);
    const rect = row?.getBoundingClientRect();
    // Mounted rows already have their real heights, even before ResizeObserver
    // delivers them. Use estimates only to bring an offscreen anchor into view.
    const top = rect?.height ? node.scrollTop + rect.top - archiveContentTop(node) - saved.offset
      : anchoredScrollTop(saved, displayItems, layout);
    if (top === null) { capture(); return; }
    if (Math.abs(node.scrollTop - top) > 0.5) {
      node.scrollTop = top;
      rememberPosition(node);
    }
  }, [capture, displayItems, layout, rowId, rememberPosition]);

  useLayoutEffect(() => {
    reader.setBeforeMutation(replacementId => {
      capture();
      if (replacementId && anchor.current) anchor.current = { id: replacementId, offset: anchor.current.offset };
    });
    return () => reader.setBeforeMutation(null);
  }, [reader, capture]);
  useLayoutEffect(() => {
    const node = log.current;
    if (!node || !visible || selected) return;
    if (pendingJump.current) {
      const id = rowId(pendingJump.current);
      if (displayItems.some(item => item.occurrenceId === id)) {
        if (reader.getSnapshot().following) reader.setFollowing(false);
        anchor.current = { id, offset: 0 };
        reader.setAnchor(id);
        pendingJump.current = null;
      }
    } else if (state.following && state.reachedFence) {
      pinToBottom(node);
    }
  }, [reader, rowId, displayItems, layout, state.following, state.reachedFence, visible, selected, pinToBottom]);
  useLayoutEffect(() => {
    const node = log.current;
    if (!node || !visible) return;
    if (!selected) {
      if (!reader.getSnapshot().following || !state.reachedFence) restoreAnchor(node);
      else {
        if (pinnedExtent.current !== node.scrollHeight) pinToBottom(node);
        capture();
      }
    }
    updateGeometry(node);
  }, [reader, restoreAnchor, windowed.start, windowed.end, state.following, state.reachedFence, visible, selected, capture, pinToBottom, updateGeometry, bodyFor]);

  useLayoutEffect(() => {
    const node = log.current;
    if (!node || !visible || selected || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => {
      let changed = false;
      for (const entry of entries) {
        const row = entry.target as HTMLElement;
        if (row.dataset.archiveRow) changed = heights.current.set(row.dataset.archiveRow, row.getBoundingClientRect().height) || changed;
      }
      const resized = entries.some(entry => entry.target === node);
      if (changed || resized) {
        if (reader.getSnapshot().following && state.reachedFence) {
          if (changed || tabPresentation || dashboard) pinToBottom(node);
        } else restoreAnchor(node);
        updateGeometry(node);
      }
      if (changed) setMeasurement(value => value + 1);
    });
    observer.observe(node);
    node.querySelectorAll("[data-archive-row]").forEach(row => observer.observe(row, { box: "border-box" }));
    return () => observer.disconnect();
  }, [reader, restoreAnchor, windowed.start, windowed.end, visible, selected, tabPresentation, dashboard, state.reachedFence, pinToBottom, updateGeometry]);

  const onBody = useCallback((item: ArchiveItem) => { capture(); setBody(item); }, [capture]);
  useEffect(()=>{
    const visibility=()=>reader.setVisible(visible && !document.hidden);
    visibility(); window.addEventListener("pageshow",visibility); document.addEventListener("visibilitychange",visibility); document.addEventListener("selectionchange",syncSelection);
    return ()=>{window.removeEventListener("pageshow",visibility);document.removeEventListener("visibilitychange",visibility);document.removeEventListener("selectionchange",syncSelection);reader.setSelection(false);};
  },[reader,visible,syncSelection]);
  useEffect(()=>{setBody(null);setShowRecords(false);},[state.sourceGeneration]);
  const jump=(item:ArchiveItem)=>{ reader.setFollowing(false); capture(); pendingJump.current=item.occurrenceId; setGeometry((old)=>({...old,top:layout[displayItems.findIndex((i)=>i.occurrenceId===rowId(item.occurrenceId))]??0})); setMeasurement((m)=>m+1); };
  const revealPicture = (item: ArchiveItem) => {
    setGallery(false);
    setViewing(null);
    jump(item);
    setToolReveal(previous => ({ id: item.occurrenceId, request: (previous?.request ?? 0) + 1 }));
    requestAnimationFrame(() => log.current?.focus({ preventScroll: true }));
  };
  const visibleIndex=indexAt(layout,geometry.top);
  const turns=state.items.filter((i)=>i.kind==="user");
  const currentTurn=last(displayItems.slice(0,visibleIndex+1).filter((i)=>i.kind==="user"))??turns[0];
  const step=async(delta:-1|1)=>{
    reader.setFollowing(false); const current=currentTurn; const index=turns.findIndex((i)=>i.occurrenceId===current?.occurrenceId);
    const target=turns[index+delta]; if(target) {jump(target);return;}
    const before=current?BigInt(current.sourceStart):null;
    const ticket=++navigation.current;setSearching(true);
    try { while(ticket===navigation.current && reader.visible) {
      const direction=delta===-1?"older":"newer";
      const cursor=delta===-1?reader.snapshot.olderCursor:reader.snapshot.newerCursor;
      await reader.load(direction,{navigate:true}); if(ticket!==navigation.current) return;
      const candidates=reader.snapshot.items.filter((i)=>i.kind==="user" && (before===null||(delta===-1?BigInt(i.sourceStart)<before:BigInt(i.sourceStart)>before)));
      const next=delta===-1?last(candidates):candidates[0];
      if(next) {pendingJump.current=next.occurrenceId;setMeasurement((m)=>m+1);return;}
      if((delta===-1?reader.snapshot.reachedStart:reader.snapshot.reachedFence)||reader.snapshot.error||!reader.visible||cursor===(delta===-1?reader.snapshot.olderCursor:reader.snapshot.newerCursor)) return;
    } } finally { if(ticket===navigation.current)setSearching(false); }
  };
  const request=useDashboardViewStore((s)=>tabId?s.userTurnRequests[tabId]??null:null);
  const requestBusy=useRef<number|null>(null);
  useEffect(()=>{
    if(!request||!tabId||state.loading||requestBusy.current===request.seq) return;
    const claimed=useDashboardViewStore.getState().claimUserTurnRequest(tabId,request.seq); if(!claimed) return;
    requestBusy.current=request.seq;
    const navigate=async()=>{
      setSearching(true);
      try {
        if(request.kind==="step") await step(request.delta);
        else if(request.kind==="label") { const item=await reader.find((i)=>i.kind==="user"&&labelsMatch(request.label,i.text),{fromLatest:true}); if(item) {pendingJump.current=item.occurrenceId;setMeasurement((m)=>m+1);} }
        else { await reader.latest(); const item=last(reader.snapshot.items.filter((i)=>i.kind==="user")); if(item) {pendingJump.current=item.occurrenceId;setMeasurement((m)=>m+1);} }
      } finally {setSearching(false);}
    };
    void navigate();
  },[request,tabId,state.loading]);
  const targetKey=useRef<string|null>(null);
  const targetReady=state.status==="ready" && !!state.sourceGeneration;
  const [activeSearchMatch, setActiveSearchMatch] = useState<string | null>(null);
  useEffect(() => {
    if(selected)return;
    setActiveSearchMatch(null);
    const target = transcriptSearch?.targetId;
    if (!target || !visible || transcriptSearch.identity !== descriptorKey(state.descriptor)) return;
    const report = (pending: boolean, reason: string | null = null) => onSearchNavigation?.(transcriptSearch.generation, transcriptSearch.navigation, pending, reason);
    if (!targetReady) { if (state.error) report(false, state.error); return; }
    const abort = new AbortController();
    let cancelled = false;
    report(true);
    const timer = setTimeout(() => { abort.abort(); report(false, "readTimeout"); }, TRANSCRIPT_SEARCH_WAIT_MS);
    const navigate = async () => {
      try {
        // Recheck after each wake: an ordinary jump can acquire the reader
        // before this continuation resumes. No await separates the final
        // loading check from find's synchronous latest startup.
        while (reader.snapshot.loading && reader.snapshot.status !== "closed" && !abort.signal.aborted) await waitForReaderIdle(reader, abort.signal);
        if (cancelled || abort.signal.aborted) return;
        if (reader.snapshot.status === "closed") { report(false, "targetMissing"); return; }
        const item = await reader.find(item => item.occurrenceId === target, { fromLatest: true, signal: abort.signal });
        if (cancelled || abort.signal.aborted) return;
        if (!item) { report(false, reader.snapshot.error ?? reader.snapshot.notice ?? "targetMissing"); return; }
        if(item.kind==="source"||item.kind==="diagnostic")setShowRecords(true);
        setToolReveal(previous=>({id:item.occurrenceId,request:(previous?.request??0)+1}));
        pendingJump.current = item.occurrenceId;
        setActiveSearchMatch(item.occurrenceId);
        setMeasurement(value => value + 1);
        report(false);
      } catch (error) { if (!cancelled && !abort.signal.aborted) report(false, String(error)); }
      finally { clearTimeout(timer); }
    };
    void navigate();
    return () => { cancelled = true; clearTimeout(timer); abort.abort(); if (pendingJump.current === target) pendingJump.current = null; };
  }, [reader, transcriptSearch?.targetId, transcriptSearch?.generation, transcriptSearch?.navigation, transcriptSearch?.identity, visible, targetReady, state.error, onSearchNavigation, selected]);
  useEffect(()=>{
    if(!targetEventId||!targetReady||selected) return;
    const key=`${targetEventId}:${targetEventRequest}:${state.sourceGeneration}`; if(targetKey.current===key) return;
    let cancelled=false;setSearching(true);
    const prefix=`${state.descriptor.expectedAgentKind}:${state.descriptor.expectedAgentSessionId}:${state.sourceGeneration}:`;
    const exact=targetEventId.startsWith(prefix) && /^\d+:\d+$/.test(targetEventId.slice(prefix.length));
    void reader.find((i)=>exact?i.occurrenceId===targetEventId:i.aliases.includes(targetEventId),{unique:!exact,fromLatest:true}).then((item)=>{if(!cancelled&&item){targetKey.current=key;if(item.kind==="source"||item.kind==="diagnostic")setShowRecords(true);setToolReveal(previous=>({id:item.occurrenceId,request:(previous?.request??0)+1}));pendingJump.current=item.occurrenceId;setMeasurement((m)=>m+1);}}).finally(()=>{if(!cancelled)setSearching(false);});
    return ()=>{cancelled=true;setSearching(false);};
  },[targetEventId,targetEventRequest,targetReady,reader,selected]);
  const different=!!descriptor&&descriptorKey(descriptor)!==descriptorKey(state.descriptor);
  const latestDisabled = !!state.loading || selected || retaining || state.status === "opening" || state.status === "closed";
  const searchFence = transcriptSearch?.query && transcriptSearch.identity === descriptorKey(state.descriptor)
    && transcriptSearch.sourceGeneration === state.sourceGeneration && transcriptSearch.snapshotEnd !== null ? BigInt(transcriptSearch.snapshotEnd) : null;
  const activeTarget = searchFence !== null && transcriptSearch?.targetId === activeSearchMatch ? activeSearchMatch : null;
  const tabNoticesInHead=tabPresentation && !!navigationTarget && !navigationHidden;
  const jumpToFirst = async () => {
    const ticket = ++navigation.current;
    firstRequest.current = ticket;
    setSearching(true);
    try {
      if (await reader.first() && ticket === navigation.current) {
        pendingJump.current = reader.snapshot.items.find(showItem)?.occurrenceId ?? null;
        setMeasurement(value => value + 1);
      }
    } finally {
      if (ticket === firstRequest.current) firstRequest.current = null;
      if (ticket === navigation.current) setSearching(false);
    }
  };
  const loadEarlier = (node: HTMLElement) => {
    const snapshot = reader.getSnapshot();
    if (!dashboard || !visible || selected || retaining || searching || body || transcriptSearch?.query
      || snapshot.status !== "ready" || snapshot.loading || snapshot.continuation || snapshot.error
      || snapshot.reachedStart || !snapshot.olderCursor || node.scrollTop > 72) return;
    capture();
    void reader.load("older");
  };
  const canBrowseImages = state.items.some(item => !!item.images?.length)
    || (state.descriptor.expectedAgentKind !== "codex" && (!state.reachedStart || !state.reachedFence));
  const actions = <div className="cmux-archive-actions">
      <button type="button" aria-label="最初へ" title="最初へ" disabled={!!state.loading||selected||state.status!=="ready"||!state.items.length} onClick={()=>void jumpToFirst()}>{compact?<ArrowUpToLine aria-hidden="true"/>:"最初へ"}</button>
      {compact?<>
        <button type="button" aria-label="前の指示へ" title="前の指示へ" disabled={!!state.loading||selected||(!turns.length&&state.reachedStart)} onClick={()=>void step(-1)}><ChevronUp aria-hidden="true"/></button>
        <button type="button" aria-label="次の指示へ" title="次の指示へ" disabled={!!state.loading||selected||(state.following&&state.reachedFence)} onClick={()=>void step(1)}><ChevronDown aria-hidden="true"/></button>
      </>:null}
      {!dashboard && <button type="button" aria-label="最新へ" title="最新へ" disabled={latestDisabled} onClick={()=>void reader.latest()}>{compact?<ArrowDownToLine aria-hidden="true"/>:"最新へ"}</button>}
      {canBrowseImages && <button type="button" className="cmux-image-gallery-open"
        aria-label="画像" title="画像" disabled={selected || state.status !== "ready" || !!state.continuation}
        onClick={() => setGallery(true)}><Images aria-hidden="true" />{!compact && "画像"}</button>}
      {tabNoticesInHead && state.notice?<DashboardGlyph icon={Info} label={explain(state.notice)} className="agent-tab-archive-status" />:null}
      {tabNoticesInHead && state.error?<DashboardStatusMark state="error" label={explain(state.error)} className="agent-tab-archive-status" />:null}
      {searching?<DashboardIconButton icon={X} label="検索を停止" onClick={()=>{navigation.current++;reader.cancelSearch();setSearching(false);}} />:null}
      {different && !dashboard && !tabPresentation?<DashboardIconButton icon={ExternalLink} label="現在の会話を開く" onClick={()=>reader.reopen(descriptor!)} />:null}
      {(state.error||state.notice==="readerBusy")&&!preparing&&!emptyConversation?<DashboardIconButton icon={RotateCcw} label="もう一度開く" disabled={latestDisabled} onClick={()=>reader.reopen()} />:null}
      {!dashboard && recordCount?<button type="button" aria-label={`記録の詳細 ${recordCount}件`} aria-pressed={showRecords} disabled={selected} title={`記録の詳細 ${recordCount}件`} onClick={()=>{capture();setShowRecords((shown)=>!shown);}}>{compact?<FileText aria-hidden="true"/>:`記録の詳細 ${recordCount}件`}</button>:null}
      {!compact?<DashboardGlyph icon={Info} label="端末の履歴は Shift+ホイール" />:null}
    </div>;
  return <div className={`cmux-archive-transcript${compact?" is-conversation":""}`} data-archive-view="true">
    {dashboard ? <ConversationActions>{actions}</ConversationActions> : compact && navigationTarget ? createPortal(actions, navigationTarget) : actions}
    {tabNoticesInHead?<div role="status" className="cmux-dashboard-sr-only" data-archive-live="true">{[state.error?explain(state.error):"",state.notice?explain(state.notice):""].filter(Boolean).join(" ")}</div>:null}
    {!descriptor && state.items.length > 0 && state.error !== "bindingChanged" ?
      <div role="status" className="cmux-archive-notice">以前の会話を表示しています</div> : null}
    {(dashboard || tabPresentation) && different ? <div role="status" className="cmux-archive-switch">
      <span title="新しい会話が始まっています">新しい会話が始まっています</span>
      <button type="button" aria-label="現在の会話を開く" onClick={() => reader.reopen(descriptor!)}>切り替える</button>
    </div> : null}
    {!tabNoticesInHead && !((dashboard || tabPresentation) && different) && state.error && (!dashboard || state.items.length > 0)?<div role="status" className="cmux-archive-notice"><DashboardStatusMark state="error" label={explain(state.error)} /></div>:null}
    {!tabNoticesInHead && state.notice && (!dashboard || state.items.length > 0)?<div role="status" className="cmux-archive-notice"><DashboardGlyph icon={Info} label={explain(state.notice)} /></div>:null}
    {!compact?<div className="cmux-archive-nav">
      <button type="button" aria-label="前の指示へ" disabled={!!state.loading||selected||(!turns.length&&state.reachedStart)} onClick={()=>void step(-1)}>▲</button>
      <button type="button" aria-label="次の指示へ" disabled={!!state.loading||selected||(state.following&&state.reachedFence)} onClick={()=>void step(1)}>▼</button>
      {turns.length ? <span>{`${Math.max(1,turns.findIndex((t)=>t.occurrenceId===currentTurn?.occurrenceId)+1)}/${turns.length}（読み込み済み）`}</span> : null}
      <span className="cmux-dashboard-user-turn-nav-label">{currentTurn?.text}</span>
    </div>:null}
    {showBoundaries && !state.reachedStart?<DashboardIconButton icon={ChevronUp} label="前の会話を読む" className="cmux-archive-boundary" disabled={!!state.loading||selected} onClick={()=>void reader.load("older")} />:!compact?<div className="cmux-archive-boundary">会話の最初</div>:null}
    <div ref={log} className="cmux-dashboard-chat-log cmux-archive-log" role="log" aria-label="会話履歴" tabIndex={0} {...inputProps} onWheel={event => {
      inputProps.onWheel(event);
      if (!event.ctrlKey && !event.defaultPrevented && event.deltaY < 0 && event.currentTarget.scrollTop <= 0) loadEarlier(event.currentTarget);
    }} onScroll={event => {
      const node = event.currentTarget;
      if (!visible) return;
      const previous = logViewport.current;
      // Full-tab controls may resize the viewport before the observer fires.
      if (tabPresentation && reader.getSnapshot().following && state.reachedFence && !selected && previous
        && previous.height !== node.clientHeight
        && node.scrollTop >= Math.min(previous.top, node.scrollHeight - node.clientHeight) - 1) {
        pinToBottom(node);
      } else if (readScroll(node)) {
        const anchored = capture();
        if (previous && node.scrollTop < previous.top) loadEarlier(node);
        if (!anchored) {
          // A fast drag can land entirely in an old spacer. Keep that logical row
          // until the next window mounts, then refine its position against the DOM.
          const index = indexAt(layout, node.scrollTop);
          const item = displayItems[index];
          if (item) {
            anchor.current = { id: item.occurrenceId, offset: layout[index] - node.scrollTop };
            reader.setAnchor(item.occurrenceId);
          }
        }
      }
      updateGeometry(node);
    }}>
      <div aria-hidden="true" style={{height:windowed.top}}/>
      {mounted.map((item,index)=>{
        const reply = dashboard && item.kind === "assistant" && item.bodyRef ? bodyFor(item) : undefined;
        const group=projection.groups.get(item.occurrenceId);
        const members=group??[item];
        const active=members.some(member=>member.occurrenceId===activeTarget);
        const revealed=members.some(member=>member.occurrenceId===toolReveal?.id);
        return <div key={item.occurrenceId} data-archive-row={item.occurrenceId} data-dashboard-event={item.occurrenceId}
        data-kind={item.kind}
        data-prev-kind={displayItems[windowed.start+index-1]?.kind}
        data-transcript-jump-active={visible&&members.some(member=>member.occurrenceId===jumpHighlight) ? "true" : undefined}
        data-agent-tab-arrival={tabPresentation&&members.some(member=>arrivals.has(member.occurrenceId)) ? "true" : undefined}
        data-transcript-search-match={searchFence !== null && members.some(member=>BigInt(member.sourceStart) < searchFence && BigInt(member.sourceEnd) <= searchFence && matchesTranscriptQuery(member, transcriptSearch!.query)) ? "true" : undefined}
        data-transcript-search-active={active ? "true" : undefined}
        className={`cmux-archive-row${active ? " cmux-archive-search-active" : ""}`}>{group ? <ArchiveToolGroup items={group} context={context} bodyDisabled={selected||retaining} revealRequest={revealed?toolReveal!.request:0} onBody={onBody} /> : <ArchiveRow
          reply={reply} onRetry={reply?.status === "failed" && !busy ? retry : undefined}
          reader={reader} claude={claude} openPicture={openPicture} item={item} compact={compact} context={context} bodyDisabled={selected||retaining} revealRequest={revealed?toolReveal!.request:0} onBody={onBody}/>}</div>;
      })}
      <div aria-hidden="true" style={{height:windowed.bottom}}/>
      {!dashboard && !displayItems.length && recordCount ? <div className="cmux-archive-notice" role="status"><DashboardGlyph icon={Info} label="この範囲には表示できる会話本文がありません。記録の詳細から内容を確認できます。" /></div> : null}
      {!state.items.length ? <ArchiveEmpty beforeFirstInstruction={emptyConversation} pending={preparing} dashboard={dashboard} unavailable={state.status!=="ready" || !!state.error || !!state.loading || !!state.continuation || state.notice==="readerBusy"} reason={state.error?explain(state.error):state.notice?explain(state.notice):state.loading?"会話を読み込んでいます":undefined}/> : null}
      {state.continuation && !preparing?<div className="cmux-archive-pending"><DashboardStatusMark state="running" label="会話の記録を読み込んでいます" /></div>:null}
    </div>
    {dashboard && <LatestRow away={(!state.following || state.status === "frozen") && !!state.items.length} unread={state.newTail}
      disabled={latestDisabled} onLatest={() => void reader.latest()} />}
    {showBoundaries && !state.reachedFence?<DashboardIconButton icon={ChevronDown} label="後の会話を読む" className="cmux-archive-boundary" disabled={!!state.loading||selected} onClick={()=>void reader.load("newer")} />:null}
    {!dashboard && state.newTail?<DashboardIconButton icon={ArrowDownToLine} label="新しい記録へ" className={tabPresentation?"agent-tab-new-records":undefined} disabled={latestDisabled} onClick={()=>void reader.latest()} />:null}
    {gallery && <ConversationGallery reader={reader} onClose={() => setGallery(false)} onJump={revealPicture} />}
    {viewing && <ImageViewer sources={viewing.images} start={viewing.start} onClose={() => setViewing(null)}
      onJump={source => {
        const item = reader.snapshot.items.find(row => row.occurrenceId === source.occurrenceId);
        if (item) revealPicture(item);
        else {
          setViewing(null);
          void reader.find(row => row.occurrenceId === source.occurrenceId, { fromLatest: true })
            .then(found => { if (found) revealPicture(found); });
        }
      }} />}
    {body?<ArchiveBody key={body.occurrenceId} reader={reader} claude={claude} item={body} onClose={()=>setBody(null)}/>:null}
  </div>;
}
const ArchiveToolGroup=memo(function ArchiveToolGroup({items,context,bodyDisabled,revealRequest,onBody}:{
  items:readonly ArchiveItem[];context:DashboardLinkContext|null;bodyDisabled:boolean;revealRequest:number;onBody:(item:ArchiveItem)=>void;
}) {
  const [open,setOpen]=useState(false),appliedReveal=useRef(0);
  useEffect(()=>{if(revealRequest&&revealRequest!==appliedReveal.current&&!bodyDisabled){appliedReveal.current=revealRequest;setOpen(true);}},[revealRequest,bodyDisabled]);
  const count=items.filter(item=>item.kind==="toolCall").length||items.length;
  const targets=items.filter(item=>item.kind==="toolCall").map(item=>{
    if(item.target) return item.target;
    // Codex command arguments may use "cmd", which older archive projections
    // leave out of target. Read the recorded argument, never invent a label.
    try {
      const input=JSON.parse(item.text);
      if(typeof input?.cmd==="string"&&input.cmd.trim()) return input.cmd as string;
    } catch { /* A truncated/custom argument still has its original text. */ }
    return item.text.split("\n")[0]||item.tool;
  });
  const target=targets.find(Boolean)??items.find(item=>item.target)?.target??items[0]?.text.split("\n")[0];
  return <details className="cmux-dashboard-msg cmux-archive-tool agent-tab-tool-group" open={open} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><span className="cmux-dashboard-tool-name">{agentTabStrings.toolGroup(count)}</span>{target?<span className="cmux-dashboard-tool-target"> · {target}</span>:null}</summary>
    <div className="cmux-archive-tool-content">{items.map((item,index)=><div key={item.occurrenceId}
      data-dashboard-event={index?item.occurrenceId:undefined} data-archive-member={item.occurrenceId}>
      <div className="cmux-dashboard-msg-who"><span>{item.kind==="toolCall"?item.tool??"ツール":"ツール結果"}</span>{item.target?<span>{item.target}</span>:null}</div>
      <div className="cmux-dashboard-msg-plain">{item.kind==="toolResult"?<ToolOutputText text={item.text} context={context}/>:<DashboardLinkedText text={item.text} context={context}/>}</div>
      {item.bodyRef?<DashboardIconButton icon={FileText} label="本文の続きを表示" disabled={bodyDisabled} onClick={()=>onBody(item)}/>:null}
    </div>)}</div>
  </details>;
});
function ArchiveEmpty({unavailable=false,reason,pending=false,dashboard=false,beforeFirstInstruction=false}:{
  unavailable?:boolean;reason?:string;pending?:boolean;dashboard?:boolean;beforeFirstInstruction?:boolean;
}) {
  if (beforeFirstInstruction || (!pending && !unavailable)) {
    return <div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty="empty" />;
  }
  if (pending) return <div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty="loading" role="status" aria-busy="true">
    <span className="cmux-dashboard-chat-preparing"><LoaderCircle aria-hidden="true" /></span>
  </div>;
  return <div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty="unavailable" role="status">
    {dashboard ? reason ?? "会話を読み込めませんでした。もう一度お試しください。"
      : <><div>{dashboardStrings.chatUnavailable}</div><DashboardGlyph icon={Info} label={`${dashboardStrings.telemetryUnavailable}${reason?` (${reason})`:""}`} /></>}
  </div>;
}
interface PictureActions {
  reader: TranscriptHistoryReader;
  openPicture: (id: string) => void;
}
function IllustratedMessage({ item, context, reader, openPicture, claude }: PictureActions & {
  item: ArchiveItem; context: DashboardLinkContext | null; claude: boolean;
}) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const sources = useMemo(() => item.images!.map(image => ({ image, reader, occurrenceId: item.occurrenceId })), [item, reader]);
  const hidden = new Set(sources.flatMap(({ image }, i) => failed.has(image.id) ? [] : [image.index ?? i]));
  const caption = claude ? visibleUserText(item, hidden) : item.text;
  return <>
    {caption && <div className="cmux-dashboard-msg-plain"><DashboardLinkedText text={caption} context={context} /></div>}
    <div className="cmux-image-strip" aria-label="添付画像">
      {sources.map((source, index) => <div className="cmux-image-cell" key={source.image.id}>
        <RecordedThumbnail source={source} index={index} open={() => openPicture(source.image.id)}
          onFailure={() => setFailed(old => old.has(source.image.id) ? old : new Set(old).add(source.image.id))} />
      </div>)}
    </div>
  </>;
}

// Only the preview's blocks need comparison. New blocks mount directly.
// Include the link destination's context and the parsed list numbering.
const ReplyBlock = memo(MarkdownBlock, (before, after) => before.context === after.context
  && before.listStart === after.listStart && JSON.stringify(before.block) === JSON.stringify(after.block));

const ReplyMarkdown = memo(function ReplyMarkdown({ text, context }: { text: string; context: DashboardLinkContext | null }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <div className="cmux-dashboard-markdown">
    {blocks.map((block, index) => <ReplyBlock key={index} block={block} context={context} />)}
  </div>;
});

const ArchiveRow=memo(function ArchiveRow({reader,claude,openPicture,item,compact,context,onBody,bodyDisabled,revealRequest,reply,onRetry}:PictureActions & {reply?:ReplyBody;onRetry?:(item:ArchiveItem)=>void;claude:boolean;item:ArchiveItem;compact:boolean;context:DashboardLinkContext|null;onBody:(item:ArchiveItem)=>void;bodyDisabled:boolean;revealRequest:number}){
  const [toolOpen,setToolOpen]=useState(false);
  const appliedReveal=useRef(0);
  useEffect(()=>{if(revealRequest&&revealRequest!==appliedReveal.current&&!bodyDisabled){appliedReveal.current=revealRequest;setToolOpen(true);}},[revealRequest,bodyDisabled]);
  const role=item.kind==="user"?"私":item.kind==="assistant"?"エージェント":item.kind==="toolCall"?item.tool??"ツール":item.kind==="toolResult"?"ツール結果":item.kind==="question"?"記録された質問":item.kind==="boundary"?"会話の区切り":item.kind==="attachment"?"添付資料":"元の記録";
  const timestamp=item.timestamp===null?null:new Date(item.timestamp);
  const time=timestamp&&Number.isFinite(timestamp.getTime())?timestamp.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}):null;
  const more=item.bodyRef && reply?.status !== "ready"?<DashboardIconButton icon={FileText} label={item.kind==="source"||item.kind==="diagnostic"?"元の記録を表示":"本文の続きを表示"} disabled={bodyDisabled} onClick={()=>onBody(item)} />:null;
  if(item.kind==="toolCall"||item.kind==="toolResult")return <details className="cmux-dashboard-msg cmux-archive-tool" open={toolOpen} onToggle={(event)=>setToolOpen(event.currentTarget.open)}>
    <summary>{compact?<span className="cmux-dashboard-tool-name">{role}</span>:role}{item.target?<span className="cmux-dashboard-tool-target">{item.target}</span>:null}{time?<span className="cmux-dashboard-tool-time">{time}</span>:null}</summary>
    <div className="cmux-archive-tool-content"><div className="cmux-dashboard-msg-plain">{item.kind==="toolResult"?<ToolOutputText text={item.text} context={context}/>:<DashboardLinkedText text={item.text} context={context}/>}</div>{more}</div>
  </details>;
  const conversation=compact&&(item.kind==="user"||item.kind==="assistant");
  return <div className={`cmux-dashboard-msg ${item.kind==="assistant"?"is-agent":item.kind==="user"?"is-user":"cmux-archive-evidence"}`} role={conversation?"group":undefined} aria-label={conversation?role:undefined} title={conversation&&time?time:undefined}>
    {!conversation?<div className="cmux-dashboard-msg-who"><span>{role}</span>{time?<span>{time}</span>:null}</div>:null}
    {item.target?<div className="cmux-archive-target">{item.target}</div>:null}
    {reply ? <ReplyMarkdown text={reply.status === "ready" ? reply.text : item.text} context={context} />
      : item.kind === "assistant" ? <MarkdownView text={item.text} context={context} />
      : item.kind === "user" && item.images?.length ? <IllustratedMessage claude={claude} item={item} context={context} reader={reader} openPicture={openPicture} />
      : <div className="cmux-dashboard-msg-plain"><DashboardLinkedText text={claude && item.kind === "user" ? visibleUserText(item) : item.text} context={context} /></div>}
    {item.kind==="question"?<DashboardGlyph icon={Info} label="回答は端末で行います" />:null}
    {reply?.status === "loading" && <span role="status">続きを読み込み中…</span>}
    {reply?.status === "failed" && <span role="status">続きを読み込めませんでした
      <DashboardIconButton icon={RotateCcw} label="もう一度読み込む" disabled={bodyDisabled || !onRetry} onClick={() => onRetry?.(item)} />
    </span>}
    {more}
  </div>;
});
function ArchiveBody({reader,claude,item,onClose}:{reader:TranscriptHistoryReader;claude:boolean;item:ArchiveItem;onClose:()=>void}) {
  const [chunk,setChunk]=useState<{text:string;cursor:string|null;sourceText:boolean}|null>(null);
  const [back,setBack]=useState<(string|null)[]>([]);
  const [position,setPosition]=useState<string|null>(null);
  const [error,setError]=useState<string|null>(null);
  const [loading,setLoading]=useState(false);
  useEffect(()=>{
    let disposed=false;const abort=new AbortController();setLoading(true);setError(null);
    void reader.readBody(item,position,abort.signal).then((p)=>{if(!disposed)setChunk(p);}).catch((e)=>{if(!disposed)setError(explain(String(e).replace(/^Error: /,"")));}).finally(()=>{if(!disposed)setLoading(false);});
    return ()=>{disposed=true;abort.abort();};
  },[reader,item,position]);
  const output = useMemo(() => {
    if (chunk && item.kind === "toolResult" && !chunk.sourceText) return tidyToolOutput(chunk.text);
    let text = chunk?.text ?? "";
    if (claude && chunk && item.kind === "user" && !chunk.sourceText) {
      if (position === null) {
        const hidden = new Set(item.images?.map((image, i) => image.index ?? i));
        text = visibleUserText({ ...item, text, bodyRef: chunk.cursor }, hidden);
      } else if (item.wrappedPaste && !chunk.cursor) {
        text = text.replace(PASTE_END, "");
      }
    }
    return { text, lossy: false };
  }, [chunk, item, position, claude]);
  return <section className="cmux-archive-body" aria-label="会話の本文"><div className="cmux-archive-actions">
    <DashboardGlyph icon={Info} label={chunk?.sourceText?"元の記録（読み取り専用）":"本文（読み取り専用）"} />
    <DashboardIconButton icon={ArrowUpToLine} label="本文の最初へ" disabled={loading||position===null} onClick={()=>{setPosition(null);setBack([]);}} />
    <DashboardIconButton icon={ChevronUp} label="前へ" disabled={loading||!back.length} onClick={()=>{setPosition(back[back.length-1]);setBack((b)=>b.slice(0,-1));}} />
    <DashboardIconButton icon={ChevronDown} label="続きへ" disabled={loading||!chunk?.cursor} onClick={()=>{setBack((b)=>[...b,position].slice(-4));setPosition(chunk!.cursor);}} />
    <DashboardIconButton icon={X} label="本文を閉じる" onClick={onClose} />
  </div>{error?<div role="status"><DashboardStatusMark state="error" label={error} /></div>:null}{!loading&&output.lossy?<ToolOutputNote/>:null}<pre tabIndex={0}>{loading?<DashboardStatusMark state="running" label="本文を読み取っています" />:archiveBodyBlocks(output.text).map((text,index)=><span key={index} data-archive-body-block="true">{text}</span>)}</pre></section>;
}
