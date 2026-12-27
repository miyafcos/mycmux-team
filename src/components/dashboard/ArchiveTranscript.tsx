import { ArrowDownToLine, ArrowUpToLine, ChevronDown, ChevronUp, ExternalLink, Images, Info, RotateCcw, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type UIEvent, type WheelEvent } from "react";
import { sameWithoutSpaces } from "../../lib/wrappedRows";
import type { RecordedImage } from "../../lib/attachmentPreviews";
import { expandCodexTabs, normalizeComposerText } from "../../lib/composerSend";
import type { ArchiveItem, TranscriptDescriptor } from "../../lib/livebrief";
import { useComposerStore } from "../../stores/composerStore";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { useLiveBriefStore } from "../../stores/liveBriefStore";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../stores/sessionAttentionStore";
import { TranscriptHistoryReader, descriptorKey, isArchiveTool, type HistoryState } from "../../stores/transcriptHistoryStore";
import { matchesTranscriptQuery, TRANSCRIPT_SEARCH_WAIT_MS } from "../../stores/transcriptSearchStore";
import { labelsMatch } from "../terminal/terminalTurnChipState";
import { explain } from "./archiveReasons";
import { ArchiveBody, ArchiveEmpty, ArchiveRow, ConversationRow } from "./ArchiveRow";
import { readReceiptText, visibleUserText } from "./archiveUserMessage";
import { ArchiveHeights, anchoredScrollTop, archiveLayout, archiveWindow, indexAt, type ArchiveAnchor } from "./archiveWindow";
import { ImageViewer } from "./AttachmentImages";
import { ConversationGallery } from "./ConversationGallery";
import { useConversationPreparation } from "./conversationPreparation";
import { endsWithOpenQuestion, omitPendingQuestion, questionAnswers } from "./conversationRows";
import { ConversationActions, ConversationJumps, useConversationBottom, useDashboardSend } from "./DashboardChatNavigation";
import type { DashboardLinkContext } from "./DashboardLinkedText";
import { DashboardGlyph, DashboardIconButton, DashboardStatusMark, DashboardUiScope } from "./DashboardUi";
import { dashboardStrings } from "./dashboardStrings";
import { MadeFiles } from "./MadeFiles";
import { QUESTION_CARD_WAIT_MS, useHeldFor } from "./questionCardWait";
import { TurnLine } from "./TurnLine";
import { useArchiveReplyBodies } from "./useArchiveReplyBodies";
import { useConversationRows } from "./useConversationRows";
import { atTranscriptBottom, useTranscriptScrollIntent } from "./useTranscriptScrollIntent";
import { useTranscriptHistory } from "./useTranscriptHistory";
import "./Conversation.css";

const last=<T,>(items:readonly T[]):T|undefined=>items[items.length-1];

/** Everything a conversation shows. Tool work stays in the history panel. */
const SPOKEN: ReadonlySet<ArchiveItem["kind"]> = new Set(["user", "assistant", "question", "boundary"]);
const isRecord = (item: ArchiveItem) => item.kind === "source" || item.kind === "diagnostic";
const isOwn = (item: ArchiveItem) => item.kind === "user";
const NO_ANSWERS: ReturnType<typeof questionAnswers> = new Map();
// ponytail: 10 pages back for the start of the newest exchange; a longer run shows when it was answered instead.
const FILL_PAGES = 10;
const EDGE_PX = 72;

const turnLine = (node: HTMLElement, head: string) =>
  Array.from(node.querySelectorAll<HTMLElement>("[data-turn-line]")).find(line => line.dataset.turnLine === head);

// Keep the whole send in the tail until its preview can be checked.
function usePendingPreviews(session: string | null, items: readonly ArchiveItem[], claude: boolean, checked: ReadonlySet<string>) {
  const track = useMemo(() => session && items.some(item => isOwn(item) && item.bodyRef && item.timestamp !== null)
    ? session : null, [items, session]);
  const pending = useComposerStore(store => track ? store.dashboardOptimisticMessagesBySession[track] : undefined);
  const used = useComposerStore(store => track ? store.dashboardEchoesBySession[track] : undefined);
  return useMemo(() => {
    if (!pending?.length) return items;
    const sends = pending.filter(message => message.state !== "failed");
    const visible = items.filter(item => {
      const at = item.timestamp;
      if (!sends.length || !isOwn(item) || !item.bodyRef || at === null
        || checked.has(item.occurrenceId) || used?.includes(item.occurrenceId)) return true;
      const hidden = new Set(item.images?.map((image, i) => image.index ?? i));
      const prefix = (claude ? visibleUserText(item, hidden) : item.text).replace(/\r\n?/g, "\n").trimStart();
      if (!prefix) return true;
      const index = sends.findIndex(message => {
        if (message.createdAt > at) return false;
        const draft = normalizeComposerText(message.text).trimStart();
        return draft.startsWith(prefix) || expandCodexTabs(draft).startsWith(prefix);
      });
      if (index < 0) return true;
      sends.splice(index, 1);
      return false;
    });
    return visible.length === items.length ? items : visible;
  }, [items, pending, used, checked, claude]);
}

function archiveContentTop(node: HTMLElement): number {
  return node.getBoundingClientRect().top + node.clientTop + (Number.parseFloat(getComputedStyle(node).paddingTop) || 0);
}

export interface ArchiveTranscriptProps {
  descriptor: TranscriptDescriptor | null;
  preparationDeadline?: number | null;
  beforeFirstInstruction?: boolean;
  /** The conversation as the tab and the dashboard show it. Without it, the whole record. */
  compact?: boolean;
  /** Follows the last record: messages on their way, and what the AI is doing. */
  tail?: ReactNode;
  visible?: boolean;
  prepared?: TranscriptHistoryReader;
  /** Full-tab loading may display its last readable window; never another binding. */
  retainedState?: HistoryState;
  tabId?: string | null;
  context?: DashboardLinkContext | null;
  targetEventId?: string | null;
  targetEventRequest?: number;
  onUserMessages?: (messages: readonly {text:string;occurredAt:number;codexImageCount?:number}[]) => void;
  transcriptSearch?: { query: string; targetId: string | null; generation: number; navigation: number; identity: string | null; snapshotEnd: string | null; sourceGeneration: string | null };
  onSearchNavigation?: (generation: number, navigation: number, pending: boolean, reason?: string | null) => void;
}
export function ArchiveTranscript(props:ArchiveTranscriptProps) {
  const reader=useTranscriptHistory(props.descriptor,props.prepared);
  const compact = Boolean(props.compact);
  const preparationActive = useConversationPreparation(props.preparationDeadline);
  return <DashboardUiScope dashboard={compact}>{reader ? <ArchiveReaderView reader={reader} {...props} preparationActive={preparationActive}/> : <>
    <ArchiveEmpty beforeFirstInstruction={compact && props.beforeFirstInstruction} unavailable pending={compact && preparationActive} dashboard={compact} reason={explain("unlinked")}/>
    {props.tail}
  </>}</DashboardUiScope>;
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

function ArchiveReaderView({reader,descriptor,preparationActive,beforeFirstInstruction,visible=true,compact=false,tail,tabId,context=null,targetEventId,targetEventRequest=0,onUserMessages,transcriptSearch,onSearchNavigation,retainedState}:ArchiveTranscriptProps&{reader:TranscriptHistoryReader;preparationActive:boolean}) {
  const currentState=useSyncExternalStore(reader.subscribe,reader.getSnapshot,reader.getSnapshot);
  const retaining=!!retainedState && currentState.status==="opening" && !!descriptor
    && descriptorKey(retainedState.descriptor)===descriptorKey(descriptor) && descriptorKey(currentState.descriptor)===descriptorKey(descriptor);
  const state=retaining?retainedState:currentState;
  const claude = state.descriptor.expectedAgentKind === "claude" || state.descriptor.expectedAgentKind === "claude-codex";
  const emptyConversation = compact && beforeFirstInstruction && !state.items.length
    && (state.error === "recordMissing" || state.error === "unlinked" || (!state.error && !state.notice && !state.continuation));
  const preparationReason = !state.error || state.error === "recordMissing" || state.error === "readerBusy";
  const initialReading = !state.error && (!!state.loading || !!state.continuation
    || state.notice === "incompleteRecord" || state.notice === "contextPending" || state.notice === "locatingRecord");
  const preparing = compact && !state.items.length && state.status !== "frozen" && state.status !== "closed"
    && preparationReason && (initialReading || (preparationActive && (!state.sourceGeneration || !!state.error)));
  const [checkedBodies, setCheckedBodies] = useState<ReadonlySet<string>>(new Set());
  useLayoutEffect(() => {
    if (!onUserMessages || state.status !== "ready" || !descriptor || descriptorKey(descriptor) !== descriptorKey(state.descriptor)) return;
    const rows = state.items.filter(item => item.kind === "user" && item.timestamp !== null);
    const echo = (item: ArchiveItem, text: string) => ({
      text, occurredAt: item.timestamp!, occurrenceId: item.occurrenceId, images: item.images,
      codexImageCount: descriptor.expectedAgentKind === "codex" ? item.codexImageCount : undefined,
    });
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
        if (text !== null && !abort.signal.aborted) {
          onUserMessages([echo(item, text)]);
          // A different ending means both messages must remain visible.
          setCheckedBodies(previous => previous.has(item.occurrenceId) ? previous
            : new Set(rows.filter(row => row === item || previous.has(row.occurrenceId)).map(row => row.occurrenceId)));
        }
      }
    })();
    return () => abort.abort();
  }, [reader, state.items, state.status, state.descriptor, descriptor, onUserMessages]);
  const log=useRef<HTMLDivElement>(null);
  const tailRef=useRef<HTMLDivElement>(null);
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
  // Only Codex restricts attachment records to images in a user message.
  const codex = state.descriptor.expectedAgentKind === "codex";
  const mirrored = useMemo(() => {
    if (!compact || !codex) return null;
    // A user row already represents its images even while its text is being verified.
    let remaining = 0, hidden: Set<string> | undefined;
    for (const item of state.items) {
      // Slot zero is a separate record, never an image block of the preceding message.
      if (item.kind === "attachment" && item.slot > 0 && remaining > 0) {
        (hidden ??= new Set<string>()).add(item.occurrenceId);
        remaining--;
      } else remaining = item.kind === "user" ? item.codexImageCount ?? item.images?.length ?? 0 : 0;
    }
    return hidden;
  }, [compact, codex, state.items]);
  const showItem = useCallback((item: ArchiveItem) => compact
    ? SPOKEN.has(item.kind) || (codex && item.kind === "attachment" && !item.tool && !item.callId && !mirrored?.has(item.occurrenceId))
    : showRecords || !isRecord(item), [compact, codex, mirrored, showRecords]);
  const recordCount = compact ? 0 : state.items.filter(isRecord).length;
  const ptySessionId = state.descriptor.ptySessionId;
  const doing = useSessionAttentionStore(store => {
    const seat = compact ? store.seatBySession[ptySessionId] : undefined;
    return seat && !seat.dormant && !seat.done_marked ? seat.kind : null;
  });
  const current = !!descriptor && descriptorKey(descriptor) === descriptorKey(state.descriptor);
  const { rows: conversation, replies, endings, lines, steps, toggle, reveal } = useConversationRows(state.items, {
    enabled: compact, startLoaded: state.reachedStart, following: state.following,
    // A page break gives no evidence that the final report was a handoff.
    active: !state.reachedFence || (current && (doing === "working" || doing === "needs_answer")),
  });
  const unfolded = usePendingPreviews(compact && current && tail && onUserMessages ? ptySessionId : null, conversation, claude, checkedBodies);
  const answers = useMemo(() => compact ? questionAnswers(state.items) : NO_ANSWERS, [compact, state.items]);
  const latest = compact && current && visible && !retaining && state.reachedFence;
  const asking = latest && doing === "needs_answer";
  // A card can come before the session says that it waits.
  const cardMayShow = asking || latest && endsWithOpenQuestion(unfolded, answers);
  // What the question card asks: empty while it lists the answers before they go out, null without a card.
  const [cardPrompt, setCardPrompt] = useState<string | null>(null);
  const noCardCame = useHeldFor(asking && cardPrompt === null, QUESTION_CARD_WAIT_MS);
  useLayoutEffect(() => {
    const node = log.current, column = node?.closest(".cmux-conversation");
    if (!cardMayShow || !node || !column) { setCardPrompt(null); return; }
    // The question card mounts separately and may still be waiting for its own data.
    const readCard = () => {
      const prompt = column.querySelector<HTMLElement>(".cmux-conversation-ask .cmux-dashboard-qcard-prompt");
      const card = prompt?.closest<HTMLElement>("[data-dashboard-question]");
      const session = card?.dataset.dashboardQuestion;
      setCardPrompt(!prompt || (session && session !== ptySessionId) || prompt.closest('[hidden], [aria-hidden="true"]')
        || prompt.checkVisibility?.({ visibilityProperty: true }) === false ? null
        : card?.dataset.askQuestionKind === "review" ? "" : prompt.textContent?.trim() || null);
    };
    readCard();
    const changes = new MutationObserver(records => {
      if (records.some(record => !node.contains(record.target))) readCard();
    });
    changes.observe(column, { childList: true, subtree: true, characterData: true,
      attributeFilter: ["hidden", "aria-hidden", "style", "data-dashboard-question", "data-ask-question-kind"] });
    return () => changes.disconnect();
  }, [cardMayShow, ptySessionId]);
  const promptId = useLiveBriefStore(store => {
    const brief = cardPrompt ? store.briefsBySession[ptySessionId] : undefined;
    return brief && brief.agentSessionId === state.descriptor.expectedAgentSessionId && sameWithoutSpaces(brief.pendingPrompt ?? "", cardPrompt!)
      && brief.promptEventId?.startsWith("question:") ? brief.promptEventId : null;
  });
  const displayItems = useMemo(() => {
    const rows = unfolded.filter(showItem);
    return cardPrompt !== null || asking && !noCardCame ? omitPendingQuestion(rows, answers, cardPrompt, promptId) : rows;
  }, [unfolded, showItem, asking, noCardCame, cardPrompt, promptId, answers]);
  const hasLongReply = useMemo(() => displayItems.some(item => item.kind === "assistant" && item.bodyRef), [displayItems]);
  const liveCwd = usePaneMetadataStore(store => compact ? store.metadata[ptySessionId]?.cwd : undefined);
  const cwd = liveCwd ?? context?.cwd ?? null;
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
  if (compact && !selected) {
    if (state.following && state.reachedFence) windowTop = Math.max(0, layout[displayItems.length] - geometry.height);
    else if (state.reachedStart && (firstRequest.current === navigation.current
      || pendingJump.current === displayItems[0]?.occurrenceId)) windowTop = 0;
    else if (hasLongReply && anchor.current && !pendingJump.current) {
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
  let newestOwn = -1;
  if (compact) for (let index = displayItems.length - 1; index >= 0 && newestOwn < 0; index--) if (isOwn(displayItems[index])) newestOwn = index;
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
    enabled: compact && hasLongReply && visible && !retaining && state.status === "ready" && current && (!tabId || tabId === descriptor.tabId),
  });

  const loadNearRef = useRef<(direction: "older" | "newer") => void>(() => {});
  const { rememberPosition, readScroll, inputProps } = useTranscriptScrollIntent(follow => {
    if (!visible || selected || retaining) return;
    const now = reader.getSnapshot();
    // The end of what is loaded is not the end of the conversation: read on from there.
    if (compact && follow && !now.following && !now.reachedFence) { loadNearRef.current("newer"); return; }
    if (now.following === follow) return;
    if (!follow) capture();
    reader.setFollowing(follow);
  });
  useLayoutEffect(() => {
    reader.setDashboardColumn(compact);
    return () => reader.setDashboardColumn(false);
  }, [reader, compact]);
  useLayoutEffect(() => {
    reader.setDrawnRows(compact ? showItem : null);
    return () => reader.setDrawnRows(null);
  }, [reader, compact, showItem]);
  useDashboardSend(compact && visible && !retaining ? state.descriptor.ptySessionId : null, () => {
    if (selected || reader.snapshot.status !== "ready") return;
    pendingJump.current = null;
    if (reader.snapshot.reachedFence || reader.snapshot.loading) reader.setFollowing(true);
    else void reader.latest();
  });

  const { atBottom, measureBottom } = useConversationBottom();
  const updateGeometry = useCallback((node: HTMLElement) => {
    // Until the first page arrives keep the current rows; clearing follow
    // intent is not a scroll to an intermediate position on the old page.
    if (compact && firstRequest.current === navigation.current && !state.reachedStart) return;
    if (compact) measureBottom(node);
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
  }, [reader, compact, state.reachedStart, state.reachedFence, displayItems, layout, measureBottom]);
  const pinnedExtent = useRef(0);
  const pinToBottom = useCallback((node: HTMLElement) => {
    pinnedExtent.current = node.scrollHeight;
    if (!atTranscriptBottom(node)) node.scrollTop = node.scrollHeight;
    rememberPosition(node);
  }, [rememberPosition]);
  const restoreAnchor = useCallback((node: HTMLElement) => {
    const saved = anchor.current;
    if (!saved) { capture(); return; }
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
  }, [capture, displayItems, layout, rememberPosition]);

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
      const id = pendingJump.current;
      if (displayItems.some(item => item.occurrenceId === id)) {
        if (reader.getSnapshot().following) reader.setFollowing(false);
        anchor.current = { id, offset: 0 };
        reader.setAnchor(id);
        pendingJump.current = null;
      } else reveal(id); // Folded away: open its reply, then come back here.
    } else if (state.following && state.reachedFence) {
      pinToBottom(node);
    }
  }, [reader, displayItems, layout, state.following, state.reachedFence, visible, selected, pinToBottom, reveal]);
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

  // The line of a reply moves to its first report and back. Keep it under the pointer, with the keyboard on it.
  const switched = useRef<{ head: string; open: boolean } | null>(null);
  const toggleTurn = useCallback((head: string) => {
    const node = log.current, from = node && turnLine(node, head)?.closest("[data-archive-row]");
    const moved = from ? toggle(head) : null;
    if (!node || !from || !moved) return;
    if (reader.getSnapshot().following) reader.setFollowing(false);
    anchor.current = { id: moved.row, offset: from.getBoundingClientRect().top - archiveContentTop(node) };
    reader.setAnchor(moved.row);
    switched.current = { head, open: moved.open };
  }, [reader, toggle]);
  useLayoutEffect(() => {
    const node = log.current, done = switched.current;
    if (!node || !done) return;
    switched.current = null;
    turnLine(node, done.head)?.querySelector("button")?.focus({ preventScroll: true });
    if (!done.open && state.reachedFence && atTranscriptBottom(node)) reader.setFollowing(true);
  }, [reader, displayItems, state.reachedFence]);
  const copyReply = useCallback(async (head: string) => {
    const reply = replies.get(head);
    if (!reply) throw new Error("unreadable");
    const blocks: string[] = [];
    const { signal } = new AbortController();
    for (const item of reply.parts) {
      const text = item.bodyRef ? await readReceiptText(reader, item, signal) : item.text;
      if (!text) throw new Error("unreadable");
      blocks.push(text);
    }
    await navigator.clipboard.writeText(blocks.join("\n"));
  }, [reader, replies]);

  useLayoutEffect(() => {
    const node = log.current;
    if (!node || !visible || selected || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => {
      let changed = false;
      for (const entry of entries) {
        const row = entry.target as HTMLElement;
        if (row.dataset.archiveRow) changed = heights.current.set(row.dataset.archiveRow, row.getBoundingClientRect().height) || changed;
      }
      const resized = entries.some(entry => !(entry.target as HTMLElement).dataset.archiveRow);
      if (changed || resized) {
        if (reader.getSnapshot().following && state.reachedFence) {
          if (changed || compact) pinToBottom(node);
        } else restoreAnchor(node);
        updateGeometry(node);
      }
      if (changed) setMeasurement(value => value + 1);
    });
    observer.observe(node);
    node.querySelectorAll("[data-archive-row]").forEach(row => observer.observe(row, { box: "border-box" }));
    if (tailRef.current) observer.observe(tailRef.current);
    return () => observer.disconnect();
  }, [reader, restoreAnchor, windowed.start, windowed.end, visible, selected, compact, state.reachedFence, pinToBottom, updateGeometry, displayItems]);

  const onBody = useCallback((item: ArchiveItem) => { capture(); setBody(item); }, [capture]);
  useEffect(()=>{
    const visibility=()=>reader.setVisible(visible && !document.hidden);
    visibility(); window.addEventListener("pageshow",visibility); document.addEventListener("visibilitychange",visibility); document.addEventListener("selectionchange",syncSelection);
    return ()=>{window.removeEventListener("pageshow",visibility);document.removeEventListener("visibilitychange",visibility);document.removeEventListener("selectionchange",syncSelection);reader.setSelection(false);};
  },[reader,visible,syncSelection]);
  useEffect(()=>{setBody(null);setShowRecords(false);},[state.sourceGeneration]);
  const jump=(item:ArchiveItem)=>{ reader.setFollowing(false); capture(); pendingJump.current=item.occurrenceId; setGeometry((old)=>({...old,top:layout[displayItems.findIndex((i)=>i.occurrenceId===item.occurrenceId)]??0})); setMeasurement((m)=>m+1); };
  const revealPicture = (item: ArchiveItem) => {
    setGallery(false);
    setViewing(null);
    jump(item);
    setToolReveal(previous => ({ id: item.occurrenceId, request: (previous?.request ?? 0) + 1 }));
    requestAnimationFrame(() => log.current?.focus({ preventScroll: true }));
  };
  const visibleIndex=indexAt(layout,geometry.top);
  const turns=state.items.filter(isOwn);
  // A conversation does not draw tool work: land on what was said about it.
  const landing = (id: string): string => {
    const items = reader.snapshot.items, at = items.findIndex(item => item.occurrenceId === id);
    if (!compact || at < 0 || showItem(items[at])) return id;
    return (items.slice(at).find(showItem) ?? last(items.slice(0, at).filter(showItem)))?.occurrenceId ?? id;
  };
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
    if (request.kind === "images") { setGallery(true); return; }
    if (request.kind === "first") { void jumpToFirst(); return; }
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
        const place = landing(item.occurrenceId);
        setToolReveal(previous=>({id:place,request:(previous?.request??0)+1}));
        pendingJump.current = place;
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
    void reader.find((i)=>exact?i.occurrenceId===targetEventId:i.aliases.includes(targetEventId),{unique:!exact,fromLatest:true}).then((item)=>{if(!cancelled&&item){targetKey.current=key;if(item.kind==="source"||item.kind==="diagnostic")setShowRecords(true);const place=landing(item.occurrenceId);setToolReveal(previous=>({id:place,request:(previous?.request??0)+1}));pendingJump.current=place;setMeasurement((m)=>m+1);}}).finally(()=>{if(!cancelled)setSearching(false);});
    return ()=>{cancelled=true;setSearching(false);};
  },[targetEventId,targetEventRequest,targetReady,reader,selected]);
  const different=!!descriptor&&descriptorKey(descriptor)!==descriptorKey(state.descriptor);
  const latestDisabled = !!state.loading || selected || retaining || state.status === "opening" || state.status === "closed";
  const searchFence = transcriptSearch?.query && transcriptSearch.identity === descriptorKey(state.descriptor)
    && transcriptSearch.sourceGeneration === state.sourceGeneration && transcriptSearch.snapshotEnd !== null ? BigInt(transcriptSearch.snapshotEnd) : null;
  const activeTarget = searchFence !== null && transcriptSearch?.targetId === activeSearchMatch ? activeSearchMatch : null;
  const jumpToFirst = async () => {
    const ticket = ++navigation.current;
    firstRequest.current = ticket;
    setSearching(true);
    try {
      if (await reader.first() && ticket === navigation.current) {
        // A record can open with pages of tool work, which a conversation does not draw.
        while (reader.visible && !reader.snapshot.reachedFence && !reader.snapshot.items.some(showItem)) {
          const cursor = reader.snapshot.newerCursor;
          await reader.load("newer", { navigate: true });
          if (ticket !== navigation.current) return;
          if (reader.snapshot.newerCursor === cursor) break;
        }
        pendingJump.current = reader.snapshot.items.find(showItem)?.occurrenceId ?? null;
        setMeasurement(value => value + 1);
      }
    } finally {
      if (ticket === firstRequest.current) firstRequest.current = null;
      if (ticket === navigation.current) setSearching(false);
    }
  };
  const stopSearch = () => { navigation.current++; reader.cancelSearch(); setSearching(false); };
  // One page at a time, keeping the text under the cursor where it is.
  const loadNear = (direction: "older" | "newer") => {
    const node = log.current, now = reader.getSnapshot();
    if (!compact || !node || !visible || selected || retaining || searching || body || transcriptSearch?.query
      || now.status !== "ready" || now.loading || now.continuation || now.error) return;
    if (direction === "older" ? now.reachedStart || !now.olderCursor || node.scrollTop > EDGE_PX
      : now.reachedFence || !now.newerCursor || node.scrollHeight - node.clientHeight - node.scrollTop > EDGE_PX) return;
    capture();
    void reader.load(direction);
  };
  loadNearRef.current = loadNear;
  const onWheel = (event: WheelEvent<HTMLElement>) => {
    inputProps.onWheel(event);
    if (!event.ctrlKey && !event.defaultPrevented && event.deltaY < 0 && event.currentTarget.scrollTop <= 0) loadNear("older");
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    inputProps.onKeyDown(event);
    if (!event.defaultPrevented && event.target === event.currentTarget && event.currentTarget.scrollTop <= 0
      && ["ArrowUp", "PageUp", "Home"].includes(event.key)) loadNear("older");
  };
  const onScroll = (event: UIEvent<HTMLElement>) => {
    const node = event.currentTarget;
    if (!visible) return;
    const previous = logViewport.current;
    // The controls below may resize the viewport before the observer fires.
    if (compact && reader.getSnapshot().following && state.reachedFence && !selected && previous
      && previous.height !== node.clientHeight
      && node.scrollTop >= Math.min(previous.top, node.scrollHeight - node.clientHeight) - 1) {
      pinToBottom(node);
    } else if (readScroll(node)) {
      const anchored = capture();
      if (previous && node.scrollTop !== previous.top) loadNear(node.scrollTop < previous.top ? "older" : "newer");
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
  };
  // The newest exchange needs its start, for its time and its files, and a page needs filling.
  const short = compact && !state.reachedStart && !state.workOnly
    && (!displayItems.length || !turns.length || layout[displayItems.length] < geometry.height);
  const [filling, setFilling] = useState(false);
  const stoppedAt = useRef<string | null>(null);
  useEffect(() => {
    if (!short) { stoppedAt.current = null; return; }
    if (filling || !state.olderCursor || stoppedAt.current === state.olderCursor || !visible || selected
      || retaining || searching || transcriptSearch?.query || state.status !== "ready" || state.loading
      || state.continuation || state.error) return;
    if (reader.full() || (displayItems.length && state.pages.length >= FILL_PAGES)) return;
    const cursor = state.olderCursor;
    setFilling(true);
    void (async () => {
      await reader.load("older", { fill: true });
      if (reader.getSnapshot().olderCursor === cursor) stoppedAt.current = cursor;
      setFilling(false);
    })();
  }, [reader, short, filling, displayItems.length, state.pages.length, state.olderCursor, state.status, state.loading, state.continuation, state.error,
    visible, selected, retaining, searching, transcriptSearch?.query]);
  const canBrowseImages = state.items.some(item => !!item.images?.length)
    || (state.descriptor.expectedAgentKind !== "codex" && (!state.reachedStart || !state.reachedFence));
  const reopenable = (!!state.error || state.notice === "readerBusy") && !preparing && !emptyConversation;
  const gallerySources = canBrowseImages && <button type="button" className="cmux-image-gallery-open" aria-label="画像" title="画像"
    disabled={selected || state.status !== "ready" || !!state.continuation} onClick={() => setGallery(true)}>
    <Images aria-hidden="true" />{!compact && "画像"}</button>;
  const firstDisabled = !!state.loading || selected || state.status !== "ready" || !state.items.length;
  const previousDisabled = !!state.loading || selected || (!turns.length && state.reachedStart);
  const nextDisabled = !!state.loading || selected || (state.following && state.reachedFence);
  const reopen = <button type="button" disabled={latestDisabled} onClick={() => reader.reopen()}>{dashboardStrings.reopenRecord}</button>;
  const said = state.error ?? state.notice;
  const older = <div aria-hidden="true" style={{ height: windowed.top }} />;
  const newer = <div aria-hidden="true" style={{ height: windowed.bottom }} />;
  const empty = !state.items.length ? <ArchiveEmpty beforeFirstInstruction={emptyConversation} pending={preparing} dashboard={compact}
    unavailable={state.status!=="ready" || !!state.error || !!state.loading || !!state.continuation || state.notice==="readerBusy"}
    reason={state.error?explain(state.error):state.notice?explain(state.notice):state.loading?"会話を読み込んでいます":undefined}
    action={compact && reopenable ? reopen : undefined} /> : null;
  const reading = (state.continuation || (!displayItems.length && state.items.length > 0 && state.loading)) && !preparing
    ? <div className="cmux-archive-pending"><DashboardStatusMark state="running" label="会話の記録を読み込んでいます" /></div> : null;
  const extra = tail ? <div ref={tailRef} className="cmux-conversation-tail">{tail}</div> : null;
  const replyText = (item: ArchiveItem) => {
    const body = item.bodyRef ? bodyFor(item) : undefined;
    return body?.status === "ready" ? body.text : item.text;
  };
  const rowOf = (item: ArchiveItem, index: number) => {
    const id = item.occurrenceId, active = id === activeTarget;
    const row = {
      "data-archive-row": id, "data-dashboard-event": id, "data-kind": item.kind,
      "data-transcript-jump-active": visible && id === jumpHighlight ? "true" : undefined,
      "data-transcript-search-match": searchFence !== null && BigInt(item.sourceStart) < searchFence && BigInt(item.sourceEnd) <= searchFence && matchesTranscriptQuery(item, transcriptSearch!.query) ? "true" : undefined,
      "data-transcript-search-active": active ? "true" : undefined,
      className: `cmux-archive-row${active ? " cmux-archive-search-active" : ""}`,
    };
    const shared = { reader, claude, openPicture, item, context, bodyDisabled: selected || retaining, onBody };
    if (!compact) return <div key={id} {...row} data-prev-kind={displayItems[index - 1]?.kind}>
      <ArchiveRow {...shared} revealRequest={id === toolReveal?.id ? toolReveal.request : 0} />
    </div>;
    const line = lines.get(id), finished = endings.get(id);
    const reply = item.kind === "assistant" && item.bodyRef ? bodyFor(item) : undefined;
    return <div key={id} {...row} data-step={!steps.has(id) ? undefined : steps.has(displayItems[index + 1]?.occurrenceId) ? "" : "last"} data-past={index < newestOwn ? "" : undefined}>
      {line ? <TurnLine reply={line} open={line.head !== id} onToggle={toggleTurn} onCopy={copyReply} /> : null}
      <ConversationRow {...shared} reply={reply} onRetry={reply?.status === "failed" && !busy ? retry : undefined} answer={answers.get(id)} />
      {finished ? <MadeFiles text={finished.parts.map(replyText).join("\n")} written={finished.written}
        cwd={cwd} since={finished.since} until={finished.at} context={context} /> : null}
    </div>;
  };
  const rows = mounted.map((item, index) => rowOf(item, windowed.start + index));
  const logProps = {
    ref: log, className: "cmux-dashboard-chat-log cmux-archive-log", role: "log", "aria-label": "会話履歴", tabIndex: 0,
    ...inputProps, onWheel, onKeyDown, onScroll,
  };
  const overlays = <>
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
  </>;
  if (compact) return <div className="cmux-archive-transcript is-conversation" data-archive-view="true">
    <ConversationActions><div className="cmux-archive-actions">
      <button type="button" aria-label="最初へ" title="最初へ" disabled={firstDisabled} onClick={() => void jumpToFirst()}><ArrowUpToLine aria-hidden="true" /></button>
      <button type="button" aria-label="前の指示へ" title="前の指示へ" disabled={previousDisabled} onClick={() => void step(-1)}><ChevronUp aria-hidden="true" /></button>
      <button type="button" aria-label="次の指示へ" title="次の指示へ" disabled={nextDisabled} onClick={() => void step(1)}><ChevronDown aria-hidden="true" /></button>
      {gallerySources}
    </div></ConversationActions>
    {different ? <div role="status" className="cmux-conversation-notice cmux-archive-switch">
      <span>新しい会話が始まっています</span>
      <button type="button" aria-label="現在の会話を開く" onClick={() => reader.reopen(descriptor!)}>切り替える</button>
    </div> : said && state.items.length > 0 ? <div role="status" className="cmux-conversation-notice cmux-archive-notice" data-error={state.error ? "" : undefined}>
      <span>{explain(said)}</span>{reopenable ? reopen : null}
    </div> : !descriptor && state.items.length > 0 ? <div role="status" className="cmux-conversation-notice cmux-archive-notice"><span>以前の会話を表示しています</span></div> : null}
    {searching ? <div role="status" className="cmux-conversation-notice is-finding"><span>{dashboardStrings.findingEarlier}</span>
      <button type="button" onClick={stopSearch}>{dashboardStrings.stopFinding}</button></div> : null}
    <div {...logProps}>
      {older}{rows}{newer}
      {!displayItems.length && (state.workOnly || state.reachedStart && state.reachedFence && state.items.some(isArchiveTool))
        ? <div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty="work" role="status">{dashboardStrings.noReplyYet}</div> : null}
      {empty}{reading}
      {state.reachedFence || !state.items.length ? extra : null}
    </div>
    {state.reachedFence || !state.items.length ? null : extra}
    <ConversationJumps away={(!state.following || state.status === "frozen") && !filling && !!state.items.length
      && !(state.reachedFence && atBottom)} unread={state.newTail}
      disabled={latestDisabled} onLatest={() => void reader.latest()}
      onPrevious={previousDisabled ? undefined : () => void step(-1)} onNext={nextDisabled ? undefined : () => void step(1)} />
    {overlays}
  </div>;
  return <div className="cmux-archive-transcript" data-archive-view="true">
    <div className="cmux-archive-actions">
      <button type="button" aria-label="最初へ" title="最初へ" disabled={firstDisabled} onClick={() => void jumpToFirst()}>最初へ</button>
      <button type="button" aria-label="最新へ" title="最新へ" disabled={latestDisabled} onClick={() => void reader.latest()}>最新へ</button>
      {gallerySources}
      {searching?<DashboardIconButton icon={X} label="検索を停止" onClick={stopSearch} />:null}
      {different?<DashboardIconButton icon={ExternalLink} label="現在の会話を開く" onClick={()=>reader.reopen(descriptor!)} />:null}
      {reopenable?<DashboardIconButton icon={RotateCcw} label={dashboardStrings.reopenRecord} disabled={latestDisabled} onClick={()=>reader.reopen()} />:null}
      {recordCount?<button type="button" aria-label={`記録の詳細 ${recordCount}件`} aria-pressed={showRecords} disabled={selected} title={`記録の詳細 ${recordCount}件`} onClick={()=>{capture();setShowRecords((shown)=>!shown);}}>{`記録の詳細 ${recordCount}件`}</button>:null}
      <DashboardGlyph icon={Info} label="端末の履歴は Shift+ホイール" />
    </div>
    {!descriptor && state.items.length > 0 && state.error !== "bindingChanged" ?
      <div role="status" className="cmux-archive-notice">以前の会話を表示しています</div> : null}
    {state.error?<div role="status" className="cmux-archive-notice"><DashboardStatusMark state="error" label={explain(state.error)} /></div>:null}
    {state.notice?<div role="status" className="cmux-archive-notice"><DashboardGlyph icon={Info} label={explain(state.notice)} /></div>:null}
    <div className="cmux-archive-nav">
      <button type="button" aria-label="前の指示へ" disabled={previousDisabled} onClick={()=>void step(-1)}>▲</button>
      <button type="button" aria-label="次の指示へ" disabled={nextDisabled} onClick={()=>void step(1)}>▼</button>
      {turns.length ? <span>{`${Math.max(1,turns.findIndex((t)=>t.occurrenceId===currentTurn?.occurrenceId)+1)}/${turns.length}（読み込み済み）`}</span> : null}
      <span className="cmux-dashboard-user-turn-nav-label">{currentTurn?.text}</span>
    </div>
    {!state.reachedStart?<DashboardIconButton icon={ChevronUp} label="前の会話を読む" className="cmux-archive-boundary" disabled={!!state.loading||selected} onClick={()=>void reader.load("older")} />:<div className="cmux-archive-boundary">会話の最初</div>}
    <div {...logProps}>
      {older}{rows}{newer}
      {!displayItems.length && recordCount ? <div className="cmux-archive-notice" role="status"><DashboardGlyph icon={Info} label="この範囲には表示できる会話本文がありません。記録の詳細から内容を確認できます。" /></div> : null}
      {empty}{reading}
    </div>
    {!state.reachedFence?<DashboardIconButton icon={ChevronDown} label="後の会話を読む" className="cmux-archive-boundary" disabled={!!state.loading||selected} onClick={()=>void reader.load("newer")} />:null}
    {state.newTail?<DashboardIconButton icon={ArrowDownToLine} label="新しい記録へ" disabled={latestDisabled} onClick={()=>void reader.latest()} />:null}
    {overlays}
  </div>;
}
