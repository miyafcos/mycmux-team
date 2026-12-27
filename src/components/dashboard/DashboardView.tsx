import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useShallow } from "zustand/react/shallow";

import { focusController, registerFocusReturnOwner } from "../../lib/focusController";
import { observeActiveSession, observeAheadSessions, suggestionState } from "../../lib/backgroundAiScheduler";
import { isEditableTarget, isNonTerminalEditor } from "../../lib/keybindings";
import { getTabDisplayFullLabel } from "../../lib/tabDisplayLabel";
import { useDashboardBackground } from "./dashboardBackground";
import { useKeybindingStore } from "../../stores/keybindingStore";
import type { AttentionCard, SessionRef } from "../../lib/attentionBridge";
import { workorderRetrySpawn } from "../../lib/workOrderCommands";
import {
  canOpenAdditionalChatColumn,
  dashboardMinimapMaxWidth,
  dashboardReportInboxOpen,
  dashboardPanelWidths,
  DASHBOARD_CHAT_COLUMN_LIMIT_MAX,
  DASHBOARD_CHAT_COLUMN_LIMIT_MIN,
  DASHBOARD_CHAT_MIN_WIDTH,
  DASHBOARD_INBOX_COLUMN_ID,
  DASHBOARD_MINIMAP_MIN_WIDTH,
  DASHBOARD_PREVIEW_COLUMN_ID,
  isDashboardInboxColumn,
  isDashboardPreviewColumn,
  isDashboardSpecialColumn,
  useDashboardViewStore,
} from "../../stores/dashboardViewStore";
import { isDashboardChatDropTarget, type PaneDragItem, usePaneDragStore } from "../../stores/paneDragStore";
import {
  stopWebPaneTranscriptPolling,
  syncWebPaneTranscripts,
  useWebPaneTranscriptStore,
  webPaneTranscriptEntry,
} from "../../stores/webPaneTranscriptStore";
import { useRecentInputStore } from "../../stores/recentInputStore";
import { useComposerStore } from "../../stores/composerStore";
import {
  connectLiveBriefStore,
  LIVE_EVENT_VISIBLE_LIMIT,
  stopEventPolling,
  syncDashboardEvents,
  useLiveBriefStore,
} from "../../stores/liveBriefStore";
import { usePaneMetadataStore, useUiStore, useWorkspaceListStore } from "../../stores/workspaceStore";
import { jumpToPaneTab } from "../../lib/jumpToPaneTab";
import { markSeatsOpened } from "../../lib/ipc";
import { useSessionAttentionStore } from "../../stores/sessionAttentionStore";
import { useDelegationFragments } from "./useDelegationFragments";
import { usePeerWindowTabs } from "./usePeerWindowTabs";
import { openSessionInWindow } from "../../lib/agentResumeOwner";
import { windowLabel } from "../../lib/windowContext";
import { isDetachedDashboardHost } from "../../lib/dashboardHost";
import { useToastStore } from "../../stores/toastStore";
import { useStallStore } from "../../stores/stallStore";
import { useWorkOrderStore } from "../../stores/workOrderStore";
import { connectReportInboxStatusFeed, useReportInboxStore } from "../../stores/reportInboxStore";
import { hasMountedTerminal, hasTerminalBuffer } from "../terminal/XTermWrapper";
import { useAskQuestionStore } from "../../stores/askQuestionStore";
import { watchAskQuestions } from "./askQuestionWatch";
import { DashboardSessionList, useFrozenCardOrder } from "./DashboardSessionList";
import { useDashboardTabOrder, useFoldedChildren } from "./useDashboardTabOrder";
import { tabRole } from "./dashboardTabOrder";
import { AttentionCards } from "./AttentionCards";
import type { AttentionFactSource } from "./attentionModel";
import { AskStrip } from "./AskStrip";
import { buildAskStripItems } from "./askStripModel";
import {
  answerWithDigit,
  plainDigit,
} from "./askQuestionDigits";
import { beginTerminalVisit } from "../terminal/useTerminalVisit";
import { dashboardMenuKeys, syncDashboardMenuPopup } from "./dashboardMenuKeys";
import { WatchStatusRow } from "./WatchStatusRow";
import {
  applyDashboardFilters,
  buildDashboardCards,
  isAgentCard,
  needsHumanCards,
  orderDashboardCards,
  partitionDashboardCards,
  type DashboardCardModel,
} from "./dashboardModel";
import { orderCardsByAttentionSection } from "./dashboardAttentionOrder";
import { dashboardStrings } from "./dashboardStrings";
import {
  ANSWER_SETTLES_MS,
  chooseOption,
  isInterventionAccepted,
  justAnswered as isJustAnswered,
  questionModel,
  useInterventionFeedbackStore,
  waitsForAnswer,
} from "./interventionRouting";
import { ReplyComposer } from "./ReplyComposer";
import { QuestionCard } from "./QuestionCard";
import { useJustAnswered } from "./TerminalAnswerRow";
import { PausedWorkOrders, WorkOrderContract } from "./WorkOrderContract";
import { targetKey } from "../../lib/livebrief";
import { LayoutMinimapPanel } from "./LayoutMinimapPanel";
import { cardWords, resolveDisplayState } from "./dashboardModel";
import { seatWaitLeft } from "../../lib/seatPresentation";
import { ChatColumn } from "./ChatColumn";
import { DashboardColumnContext } from "./dashboardColumnContext";
import { TrialConversation } from "../terminal/TrialConversation";
import { trialTabName, trialUiEnabled, type AgentWireTabProjection } from "../../lib/agentWireProduct";
import {
  selectTrialDashboardTab, useTrialConversationStore, useTrialTabs, useTrialWindow,
} from "../../stores/trialConversationStore";
import { chatColumnColor } from "../../lib/chatColumnColors";
import ErrorBoundary from "../common/ErrorBoundary";
import BrowserPane from "../workspace/BrowserPane";
import "./DashboardView.css";
import "./DashboardChatSurface.css";
import "./DashboardA.css";
import "./DashboardBackground.css";
import { ArrowLeft, Pin, PinOff, SlidersHorizontal, X } from "lucide-react";
import { DashboardIconButton, DashboardStatusMark } from "./DashboardUi";

/** 番号キーで撃てる選択肢。ここを増やすなら dashboardStrings.numberKeyHint も直す。 */
const NUMBER_KEYS = ["1", "2", "3"];
const DASHBOARD_LIST_DRAG_THRESHOLD_PX = 9;
const DASHBOARD_CHAT_COLUMN_MOTION_MS = 180;
const DASHBOARD_CHAT_DROP_INDICATOR_WIDTH = 3;
const CHAT_COLUMN_LIMIT_CHOICES = Array.from(
  { length: DASHBOARD_CHAT_COLUMN_LIMIT_MAX - DASHBOARD_CHAT_COLUMN_LIMIT_MIN + 1 },
  (_, index) => DASHBOARD_CHAT_COLUMN_LIMIT_MIN + index,
);

type ChatSlot = { kind: "chat"; card: DashboardCardModel } | { kind: "inbox" } | { kind: "preview" };

function chatSlotId(slot: ChatSlot): string {
  if (slot.kind === "inbox") return DASHBOARD_INBOX_COLUMN_ID;
  if (slot.kind === "preview") return DASHBOARD_PREVIEW_COLUMN_ID;
  return slot.card.tab.id;
}

export function clampDashboardChatDropIndicatorOffset(offsetX: number, rootWidth: number, indicatorWidth = DASHBOARD_CHAT_DROP_INDICATOR_WIDTH): number {
  const safeRootWidth = Number.isFinite(rootWidth) ? Math.max(0, rootWidth) : 0;
  const safeOffsetX = Number.isFinite(offsetX) ? offsetX : 0;
  const halfWidth = Math.min(Math.max(0, indicatorWidth / 2), safeRootWidth / 2);
  return Math.min(safeRootWidth - halfWidth, Math.max(halfWidth, safeOffsetX));
}

function useReducedMotion(): boolean {
  const [reducedMotion, setReducedMotion] = useState(() => (
    typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
  ));

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!media) return;
    const update = () => setReducedMotion(media.matches);
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, []);

  return reducedMotion;
}

interface TrialDashboardSelection {
  tabs: AgentWireTabProjection[];
  active?: AgentWireTabProjection;
  select: (tab?: string) => void;
}

const reportLabels = {
  "done-marker": "完了の報告が届きました。",
  verdict: "判定が届きました。",
  "test-pass": "テストが通りました。",
  "test-fail": "テストが失敗しました。",
  "turn-ended": "応答が終わりました。",
  "process-exit": "プログラムが終了しました。",
};

function ReportList() {
  const batches = useReportInboxStore(state => state.dispatchBatchesById);
  const rows = Object.values(batches).reverse().flatMap(report => {
    if (!report) return [];
    return report.batch.assignments.flatMap(assignment => {
      const member = report.membersByAssignmentId[assignment.id];
      if (assignment.state !== "received" || !member?.evidences.length) return [];
      const index = member.evidences.length - 1;
      return <li key={assignment.id}>
        <strong>{member.label}</strong> {member.evidenceNotes[index]?.detail || reportLabels[member.evidences[index].kind]}
      </li>;
    });
  });
  if (!rows.length) return null;
  return <section className="cmux-dashboard-reports">
    <strong>報告</strong>
    <ul aria-label="報告">{rows}</ul>
  </section>;
}

function ColumnComposer({ card, cards, questionActive, active }: {
  card: DashboardCardModel | null;
  cards: readonly DashboardCardModel[];
  questionActive?: boolean;
  active: boolean;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const justAnswered = useJustAnswered(card?.tab.sessionId, card?.attention);
  return <>
    {card && <WorkOrderContract card={card} mentionTargets={cards} reportInboxOpen={false}
      onFix={() => input.current?.focus()} />}
    <ReplyComposer card={card} inputRef={input} mentionTargets={cards} inbox={!card}
      showSuggestions={active && !!card} questionActive={questionActive && !justAnswered} showsSentBubbles />
  </>;
}

function DashboardView({ onClose, trial }: { onClose: () => void; trial?: TrialDashboardSelection }) {
  const activeTrialTab = trial?.active;
  const leaveTrial = activeTrialTab ? trial?.select : undefined;
  const wallpaper = useDashboardBackground();
  const rootRef = useRef<HTMLDivElement>(null);
  const chatColumnsRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const pendingSearchFocusRef = useRef(false);
  const focusSessionInput = useCallback((sessionId: string) => {
    const fields = chatColumnsRef.current?.querySelectorAll<HTMLTextAreaElement>("textarea[data-dashboard-composer-session]");
    Array.from(fields ?? []).find(field => field.dataset.dashboardComposerSession === sessionId)?.focus();
  }, []);
  const yourTurnComposerRef = useRef<HTMLTextAreaElement>(null);
  const yourTurnTabId = useDashboardViewStore((state) => state.yourTurnTabId);
  const resizeRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const suppressDashboardListClickRef = useRef(false);
  const clickedRowRef = useRef<string | null>(null);
  const [previewLauncherId, setPreviewLauncherId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [listHovered, setListHovered] = useState(false);
  useEffect(() => {
    const intervalId = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(intervalId);
  }, []);
  // Rows still without a seat say so as soon as the start-up wait ends.
  useEffect(() => {
    const left = seatWaitLeft();
    if (!left) return;
    const timeoutId = window.setTimeout(() => setNow(Date.now()), left + 1);
    return () => window.clearTimeout(timeoutId);
  }, []);
  const [listFocused, setListFocused] = useState(false);
  const [resizingMinimap, setResizingMinimap] = useState(false);
  const [viewportWidth, setViewportWidth] = useState(() => typeof window === "undefined" ? 0 : window.innerWidth);
  const [columnMotion, setColumnMotion] = useState<{ tabId: string; kind: "add" } | null>(null);
  const [closingColumn, setClosingColumn] = useState<{ slot: ChatSlot; openIndex: number } | null>(null);
  const [draggedChatColumnTabId, setDraggedChatColumnTabId] = useState<string | null>(null);
  // Counter, not a boolean: repeated drops on a full chat area must restart the
  // pulse instead of being swallowed as "already true".
  const [chatColumnCapPulse, setChatColumnCapPulse] = useState(0);
  const previousOpenColumnTabIdsRef = useRef<string[] | null>(null);
  const reducedMotion = useReducedMotion();
  const contractsBySession = useWorkOrderStore((state) => state.contractDraftBySession);
  const viewState = useDashboardViewStore(useShallow((state) => ({
    query: state.query,
    workspaceFilter: state.workspaceFilter,
    agentFilter: state.agentFilter,
    stateFilter: state.stateFilter,
    selectedTabId: state.selectedTabId,
    chatColumnTabIds: state.chatColumnTabIds,
    activeChatColumn: state.activeChatColumn,
    chatColumnLimit: state.chatColumnLimit,
    pinnedChatColumnTabIds: state.pinnedChatColumnTabIds,
    previewColumn: state.previewColumn,
    highlightedEventId: state.highlightedEventId,
    highlightedEventRequest: state.highlightedEventRequest,
    setQuery: state.setQuery,
    setWorkspaceFilter: state.setWorkspaceFilter,
    setAgentFilter: state.setAgentFilter,
    setStateFilter: state.setStateFilter,
    setSelectedTabId: state.setSelectedTabId,
    toggleChatColumn: state.toggleChatColumn,
    selectConversation: state.selectConversation,
    focusChatColumn: state.focusChatColumn,
    setChatColumnLimit: state.setChatColumnLimit,
    toggleChatColumnPin: state.toggleChatColumnPin,
    addChatColumn: state.addChatColumn,
    moveChatColumn: state.moveChatColumn,
    insertChatColumn: state.insertChatColumn,
    setActiveChatColumn: state.setActiveChatColumn,
    removeChatColumn: state.removeChatColumn,
    openOrReloadPreviewColumn: state.openOrReloadPreviewColumn,
    setPreviewDirty: state.setPreviewDirty,
    applyPreviewSaved: state.applyPreviewSaved,
    setHighlightedEventId: state.setHighlightedEventId,
    minimapWidth: state.minimapWidth,
    minimapCollapsed: state.minimapCollapsed,
    toggleMinimapCollapsed: state.toggleMinimapCollapsed,
    setMinimapWidth: state.setMinimapWidth,
    sessionListCollapsed: state.sessionListCollapsed,
    toggleSessionListCollapsed: state.toggleSessionListCollapsed,
  })));
  const minimapMaxWidth = dashboardMinimapMaxWidth(viewportWidth, viewState.sessionListCollapsed);
  const canResizeMinimap = !viewState.minimapCollapsed && minimapMaxWidth > DASHBOARD_MINIMAP_MIN_WIDTH;
  const { minimapWidth, sessionListWidth, compact, chatWidth } = dashboardPanelWidths(
    viewportWidth, viewState.minimapWidth, viewState.sessionListCollapsed, viewState.minimapCollapsed,
  );
  const workspaces = useWorkspaceListStore((state) => state.workspaces);
  const peerWindowTabs = usePeerWindowTabs();
  useDelegationFragments(workspaces);
  const dragItem = usePaneDragStore((state) => state.item);
  const dragPointer = usePaneDragStore((state) => state.pointer);
  const dashboardChatDropPreview = usePaneDragStore((state) => state.dashboardChatDropPreview);
  const activePaneSessionId = useUiStore((state) => state.activePaneId);
  const metadataState = usePaneMetadataStore(useShallow((state) => ({
    metadata: state.metadata,
    volatileMetadata: state.volatileMetadata,
    lastLog: state.lastLog,
    lastLogAt: state.lastLogAt,
  })));
  const stallsBySession = useStallStore((state) => state.entries);
  const peerSilence = useStallStore((state) => state.peerSilence);
  const attentionState = useSessionAttentionStore(useShallow((state) => ({
    attentionBySession: state.attentionBySession,
    statusSignalsBySession: state.statusSignalsBySession,
    seatBySession: state.seatBySession,
    dormantCompletionsBySession: state.dormantCompletionsBySession,
    seenAttentionByTab: state.seenAttentionByTab,
  })));
  const briefsBySession = useLiveBriefStore((state) => state.briefsBySession);
  const observationsBySession = useLiveBriefStore((state) => state.observationsBySession);
  const eventsBySession = useLiveBriefStore((state) => state.eventsBySession);
  const eventsFetchedAtBySession = useLiveBriefStore((state) => state.eventsFetchedAtBySession);
  const listEventsBySession = useLiveBriefStore((state) => state.listEventsBySession);
  const reportInboxState = useReportInboxStore(useShallow((state) => ({
    ingestLiveBriefs: state.ingestLiveBriefs,
    ingestSemanticEvents: state.ingestSemanticEvents,
  })));
  const recentBySession = useRecentInputStore(state => state.recentBySession);
  const dashboardSentAtBySession = useComposerStore(state => state.dashboardSentAtBySession);
  const cards = useMemo(() => buildDashboardCards(workspaces, {
    dashboardSentAtBySession, recentBySession, eventsBySession, listEventsBySession,
    peerWindowTabs,
    metadataBySession: metadataState.metadata,
    volatileMetadataBySession: metadataState.volatileMetadata,
    lastLogBySession: metadataState.lastLog,
    lastLogAtBySession: metadataState.lastLogAt,
    attentionBySession: attentionState.attentionBySession,
    statusSignalsBySession: attentionState.statusSignalsBySession,
    seatBySession: attentionState.seatBySession,
    observationsBySession,
    dormantCompletionsBySession: attentionState.dormantCompletionsBySession,
    seenAttentionByTab: attentionState.seenAttentionByTab,
    stallsBySession, peerSilence,
    briefsBySession,
    now,
    hasTerminalBuffer,
  }), [dashboardSentAtBySession, recentBySession, eventsBySession, listEventsBySession, attentionState, briefsBySession, observationsBySession, metadataState, now, stallsBySession, peerSilence, workspaces, peerWindowTabs]);
  const askBySession = useAskQuestionStore((state) => state.bySession);
  // What was answered here comes back on its own when the answer did not arrive.
  const nextAnswerDue = useMemo(() => Math.min(...Object.values(askBySession)
    .map((ask) => (ask.answered?.at ?? 0) + ANSWER_SETTLES_MS).filter((due) => due > now)), [askBySession, now]);
  useEffect(() => {
    if (!Number.isFinite(nextAnswerDue)) return;
    const timeoutId = window.setTimeout(() => setNow(Math.max(Date.now(), nextAnswerDue)), nextAnswerDue - Date.now());
    return () => window.clearTimeout(timeoutId);
  }, [nextAnswerDue]);
  const attentionFactSources = useMemo<AttentionFactSource[]>(() => cards.map((card) => ({
    sessionId: card.tab.sessionId,
    tab: card.tab,
    label: card.label,
    brief: card.brief,
    attention: card.attention,
    ask: askBySession[card.tab.sessionId],
    noUpdateMinutes: card.noUpdateMinutes,
    now: card.now,
    queuedInput: card.stall?.reason === "queued_input" ? card.stall.detail ?? null : null,
  })), [askBySession, cards]);
  const yourTurnCard = cards.find((card) => card.tab.id === yourTurnTabId);
  const yourTurnWords = yourTurnCard ? cardWords(yourTurnCard) : null;
  const yourTurnAnswered = Boolean(yourTurnCard && isJustAnswered(askBySession[yourTurnCard.tab.sessionId], yourTurnCard.attention, now));
  const minimapDisplayStateByTabId = useMemo(() => new Map(cards.map((card) => [card.tab.id, resolveDisplayState(card)] as const)), [cards]);
  const filteredCards = useMemo(() => applyDashboardFilters(cards, {
    query: viewState.query,
    workspaceId: null,
    needsHumanOnly: false,
    agentKind: null,
    stateFilter: null,
  }), [cards, viewState.query]);

  const frozen = !viewState.sessionListCollapsed && (listHovered || listFocused || !!dragItem);
  const foldHeld = !viewState.sessionListCollapsed && (listHovered || !!dragItem);
  const foldedChildren = useFoldedChildren(cards, viewState.chatColumnTabIds, peerWindowTabs, now);
  const listOrder = useDashboardTabOrder(cards, filteredCards, minimapDisplayStateByTabId, frozen,
    foldedChildren, Boolean(viewState.query), foldHeld);
  // A display toggle must not change background observation priorities or
  // the existing Tab shortcut for urgent sessions.
  const liveOrdered = useMemo(() => orderDashboardCards(filteredCards, "attention"), [filteredCards]);
  const orderedCards = useFrozenCardOrder(liveOrdered, frozen);
  const liveUrgent = useMemo(() => needsHumanCards(filteredCards), [filteredCards]);
  const urgentCards = useFrozenCardOrder(liveUrgent, frozen);
  const partitions = useMemo(() => partitionDashboardCards(orderedCards), [orderedCards]);
  const observedCards = useMemo(() => orderCardsByAttentionSection([
      ...urgentCards,
      ...partitions.active,
      ...partitions.deferred,
    ]), [partitions, urgentCards]);
  // selectedTabId is the active column. Open columns can include the inbox
  // sentinel, so missing session ids stay in the slot list instead of vanishing.
  const selectedCard = cards.find((card) => card.tab.id === viewState.selectedTabId) ?? null;
  const chatColumnTabIds = viewState.chatColumnTabIds;
  const activeChatColumn = chatColumnTabIds.length
    ? Math.max(0, Math.min(chatColumnTabIds.length - 1, viewState.activeChatColumn))
    : 0;
  const chatColumnSlots = chatColumnTabIds.flatMap((tabId): ChatSlot[] => {
    if (isDashboardInboxColumn(tabId)) return [{ kind: "inbox" }];
    if (isDashboardPreviewColumn(tabId)) return [{ kind: "preview" }];
    const card = cards.find((candidate) => candidate.tab.id === tabId);
    return card ? [{ kind: "chat", card }] : [];
  });
  const chatColumnCards = chatColumnSlots.flatMap((slot) => slot.kind === "chat" ? [slot.card] : []);
  const activeColumnTabId = chatColumnTabIds[activeChatColumn] ?? null;
  useEffect(() => {
    if (previewLauncherId && previewLauncherId !== activeColumnTabId) setPreviewLauncherId(null);
  }, [activeColumnTabId, previewLauncherId]);
  const renderedColumnKey = JSON.stringify(chatColumnSlots.map(slot => slot.kind === "chat" ? slot.card.tab.id : slot.kind));
  const compactScrollTimerRef = useRef<number | null>(null);
  const selectSettledCompactColumn = useCallback(() => {
    if (viewportWidth >= 1000) return;
    const columns = chatColumnsRef.current;
    const state = useDashboardViewStore.getState();
    if (!columns || !state.open) return;
    const visible = Array.from(columns.querySelectorAll<HTMLElement>("[data-dashboard-chat-column]"))
      .filter(column => state.chatColumnTabIds.includes(column.dataset.dashboardChatColumn!))
      .sort((left, right) => Math.abs(left.offsetLeft - columns.scrollLeft) - Math.abs(right.offsetLeft - columns.scrollLeft))[0];
    const index = visible ? state.chatColumnTabIds.indexOf(visible.dataset.dashboardChatColumn!) : -1;
    if (index >= 0 && index !== state.activeChatColumn) state.setActiveChatColumn(index);
  }, [viewportWidth]);
  const scheduleCompactColumnSelection = useCallback(() => {
    if (compactScrollTimerRef.current !== null) window.clearTimeout(compactScrollTimerRef.current);
    compactScrollTimerRef.current = window.setTimeout(() => {
      compactScrollTimerRef.current = null;
      selectSettledCompactColumn();
    }, 150);
  }, [selectSettledCompactColumn]);
  useEffect(() => {
    const columns = chatColumnsRef.current;
    const settled = () => {
      if (compactScrollTimerRef.current !== null) window.clearTimeout(compactScrollTimerRef.current);
      compactScrollTimerRef.current = null;
      selectSettledCompactColumn();
    };
    columns?.addEventListener("scrollend", settled);
    return () => {
      columns?.removeEventListener("scrollend", settled);
      if (compactScrollTimerRef.current !== null) window.clearTimeout(compactScrollTimerRef.current);
    };
  }, [selectSettledCompactColumn]);
  useLayoutEffect(() => {
    if (viewportWidth >= 1000) return;
    const columns = chatColumnsRef.current;
    const active = columns?.querySelector<HTMLElement>("[data-dashboard-chat-column][data-active='true']");
    if (columns && active) columns.scrollLeft = active.offsetLeft;
  }, [activeColumnTabId, viewportWidth, renderedColumnKey, chatWidth]);
  const registerPreviewFocusOwner = useCallback((article: HTMLElement | null) => {
    if (!article) return;
    return registerFocusReturnOwner(article, {
      isLive: () => {
        const state = useDashboardViewStore.getState();
        return state.open && Boolean(state.previewColumn) && state.chatColumnTabIds.includes(DASHBOARD_PREVIEW_COLUMN_ID);
      },
      fallback: () => article.querySelector<HTMLElement>("header[tabindex]"),
    });
  }, []);
  // Do not fall back to another card if a stale layout id disappears.
  const activeColumnCard = !activeTrialTab && activeColumnTabId && !isDashboardSpecialColumn(activeColumnTabId)
    ? cards.find((candidate) => candidate.tab.id === activeColumnTabId) ?? null
    : null;
  const selectedSessionId = selectedCard?.tab.sessionId ?? null;
  const activeColumnSessionId = activeColumnCard?.tab.sessionId ?? null;
  const activeColumnEvents = activeColumnSessionId ? eventsBySession[activeColumnSessionId] : undefined;
  const activeColumnTranscriptEvents = activeColumnEvents
    ?? (activeColumnSessionId ? listEventsBySession[activeColumnSessionId] ?? [] : []);
  const activeColumnAsk = activeColumnSessionId ? askBySession[activeColumnSessionId]?.screen : undefined;
  const activeColumnQuestion = activeColumnCard?.telemetryHealth !== "ended"
    && (activeColumnAsk ?? questionModel(activeColumnCard?.brief, activeColumnTranscriptEvents, activeColumnCard?.attention));
  // The question, or the review of its answers, is on a card in this column.
  const askedInColumn = Boolean(activeColumnAsk) && activeColumnCard && activeColumnCard.telemetryHealth !== "ended"
    && !activeColumnCard.dormantCompletion && activeColumnCard.tab.type !== "web" && activeColumnCard.tab.type !== "launcher"
    && (!activeColumnCard.attention || activeColumnCard.attention.kind === "input");
  const activeColumnCwd = activeColumnSessionId ? metadataState.metadata[activeColumnSessionId]?.cwd ?? null : null;
  useEffect(() => {
    if (!activeColumnCard || !activeColumnSessionId) {
      observeActiveSession(null);
      return;
    }
    observeActiveSession({
      sessionId: activeColumnSessionId,
      displayState: resolveDisplayState(activeColumnCard),
      questionActive: Boolean(activeColumnQuestion),
      eventSeq: briefsBySession[activeColumnSessionId]?.eventSeq ?? 0,
      tabLabel: getTabDisplayFullLabel(activeColumnCard.tab),
      cwd: activeColumnCwd,
    });
  }, [activeColumnCard, activeColumnSessionId, activeColumnQuestion, briefsBySession, activeColumnCwd]);
  useEffect(() => () => observeActiveSession(null), []);
  // Sessions on screen that the reader has not opened yet. Preparing their
  // suggestion now is what turns a first visit from a 30-80s wait into an
  // answer that is already there; the scheduler bounds how many actually run.
  const aheadKey = observedCards.map((card) => `${card.tab.sessionId}:${suggestionState(resolveDisplayState(card))}`).join(",");
  useEffect(() => {
    observeAheadSessions(observedCards.map((card) => ({
      sessionId: card.tab.sessionId,
      displayState: resolveDisplayState(card),
      questionActive: false,
      eventSeq: briefsBySession[card.tab.sessionId]?.eventSeq ?? 0,
      tabLabel: getTabDisplayFullLabel(card.tab),
      cwd: metadataState.metadata[card.tab.sessionId]?.cwd ?? null,
    })));
    // observedCards is rebuilt on every poll; aheadKey keeps this to real changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aheadKey]);
  const attentionOpen = dashboardReportInboxOpen(chatColumnTabIds);
  const openChatColumnTabIds = useMemo(
    () => chatColumnSlots.map(chatSlotId),
    [chatColumnSlots],
  );
  const openSessionTabIds = useMemo(
    () => chatColumnSlots.flatMap((slot) => slot.kind === "chat" ? [slot.card.tab.id] : []),
    [chatColumnSlots],
  );
  const renderedChatColumns = useMemo(() => {
    if (!closingColumn) return chatColumnSlots;
    const closingId = chatSlotId(closingColumn.slot);
    const columns = chatColumnSlots.filter((slot) => chatSlotId(slot) !== closingId);
    columns.splice(Math.min(closingColumn.openIndex, columns.length), 0, closingColumn.slot);
    return columns;
  }, [closingColumn, chatColumnSlots]);

  const refreshDashboardChatDropPreview = useCallback((item: PaneDragItem | null, pointer: { x: number; y: number } | null, columnDrag = false) => {
    const setPreview = usePaneDragStore.getState().setDashboardChatDropPreview;
    if (!item || item.kind !== "tab" || !pointer) {
      setPreview(null);
      return;
    }
    const columnsRoot = chatColumnsRef.current;
    const hit = document.elementFromPoint(pointer.x, pointer.y);
    if (!columnsRoot || !hit || !columnsRoot.contains(hit) || !isDashboardChatDropTarget(hit)) {
      setPreview(null);
      return;
    }
    const existingIndex = chatColumnTabIds.indexOf(item.tabId);
    if (existingIndex >= 0 && !columnDrag) {
      setPreview({ kind: "existing", tabId: item.tabId, index: existingIndex });
      return;
    }
    if (!columnDrag && chatColumnTabIds.length >= viewState.chatColumnLimit
      && !canOpenAdditionalChatColumn(
        chatColumnTabIds,
        viewState.chatColumnLimit,
        viewState.pinnedChatColumnTabIds,
        activeColumnTabId,
      )) {
      setPreview({ kind: "full" });
      return;
    }
    const rootRect = columnsRoot.getBoundingClientRect();
    const boundaries = Array.from(columnsRoot.querySelectorAll<HTMLElement>("[data-dashboard-chat-column]"))
      .flatMap((column) => {
        const tabId = column.dataset.dashboardChatColumn;
        const index = tabId ? chatColumnTabIds.indexOf(tabId) : -1;
        if (index < 0) return [];
        const rect = column.getBoundingClientRect();
        return [
          { index, x: rect.left },
          { index: index + 1, x: rect.right },
        ];
      });
    if (!boundaries.length) {
      setPreview(null);
      return;
    }
    const nearest = boundaries.reduce((best, boundary) => (
      Math.abs(boundary.x - pointer.x) < Math.abs(best.x - pointer.x) ? boundary : best
    ));
    setPreview({
      kind: "insert",
      index: nearest.index,
      offsetX: clampDashboardChatDropIndicatorOffset(nearest.x - rootRect.left, rootRect.width),
    });
  }, [activeColumnTabId, chatColumnTabIds, viewState.chatColumnLimit, viewState.pinnedChatColumnTabIds]);

  useLayoutEffect(() => {
    if (dragItem?.surface !== "minimap") return;
    refreshDashboardChatDropPreview(dragItem, dragPointer);
  }, [dragItem, dragPointer, refreshDashboardChatDropPreview]);

  useLayoutEffect(() => {
    const previous = previousOpenColumnTabIdsRef.current;
    previousOpenColumnTabIdsRef.current = openChatColumnTabIds;
    if (!previous || reducedMotion || closingColumn) return;
    const addedTabIds = openChatColumnTabIds.filter((tabId) => !previous.includes(tabId));
    if (openChatColumnTabIds.length === previous.length + 1 && addedTabIds.length === 1) {
      setColumnMotion({ tabId: addedTabIds[0], kind: "add" });
    }
  }, [closingColumn, openChatColumnTabIds, reducedMotion]);

  useEffect(() => {
    if (!columnMotion) return;
    const timer = window.setTimeout(() => setColumnMotion(null), DASHBOARD_CHAT_COLUMN_MOTION_MS);
    return () => window.clearTimeout(timer);
  }, [columnMotion]);

  useEffect(() => {
    if (!closingColumn) return;
    const timer = window.setTimeout(() => setClosingColumn(null), DASHBOARD_CHAT_COLUMN_MOTION_MS);
    return () => window.clearTimeout(timer);
  }, [closingColumn]);

  useEffect(() => {
    if (chatColumnCapPulse === 0) return;
    const timer = window.setTimeout(() => setChatColumnCapPulse(0), DASHBOARD_CHAT_COLUMN_MOTION_MS);
    return () => window.clearTimeout(timer);
  }, [chatColumnCapPulse]);
  const askItems = useMemo(() => buildAskStripItems(filteredCards.map((card) => ({
    tabId: card.tab.id,
    sessionId: card.tab.sessionId,
    label: card.label,
    brief: card.brief,
    events: listEventsBySession?.[card.tab.sessionId],
    ask: askBySession[card.tab.sessionId],
    attention: card.attention,
  })), now), [askBySession, filteredCards, listEventsBySession, now]);
  // 「既読にする」対象は未読の done 通知そのもの。表示状態 (done) とは一致しないことがある。
  const clearableCards = useMemo(
    () => cards.filter((card) => card.attentionCategory === "done"),
    [cards],
  );
  const filterActive = Boolean(viewState.query);

  const jumpingToTab = useRef(false);
  useEffect(() => {
    const ui = useUiStore.getState();
    const previous = ui.activePaneId ?? ui.lastActivePaneId;
    const main = useDashboardViewStore.getState().open && !isDetachedDashboardHost();
    focusController.request("programmatic", { sessionId: null, focus: false });
    const timer = window.setTimeout(() => rootRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      // Button, Escape and shell toggle all unmount after the panes become visible.
      const canReturn = () => document.hasFocus() && !useDashboardViewStore.getState().open;
      if (!main || jumpingToTab.current || !canReturn() || isNonTerminalEditor(document.activeElement)) return;
      const { zoomedPaneId, activePaneId, lastActivePaneId } = useUiStore.getState();
      const visible = useWorkspaceListStore.getState().getActiveWorkspace()?.panes
        .filter(pane => !zoomedPaneId || pane.id === zoomedPaneId)
        .map(pane => (pane.tabs.find(tab => tab.id === pane.activeTabId) ?? pane.tabs[0])?.sessionId) ?? [];
      // Opening clears the active tab, so one that is active now was chosen from here. While the chosen
      // or the previous tab is still visible, input never moves to a neighbour, even if it is no terminal.
      // Undoing a rearrangement from here goes back to the tab used before it.
      const kept = [activePaneId, lastActivePaneId, previous].find(id => id && visible.includes(id));
      const terminal = focusController.resolveEligibleTerminal(...(kept ? [kept] : visible));
      const sessionId = kept ?? terminal ?? visible[0];
      if (!sessionId) return;
      focusController.request("programmatic", { sessionId, focus: false });
      if (!terminal) return;
      focusController.focusSessionSoon(terminal, {
        immediate: true, requireRegisteredTarget: true, requireEligibleTerminal: true, focusGuard: canReturn,
      });
    };
  }, []);

  useEffect(() => {
    const updateViewportWidth = () => {
      const measured = rootRef.current?.getBoundingClientRect().width ?? 0;
      setViewportWidth(measured || window.innerWidth);
    };
    updateViewportWidth();
    window.addEventListener("resize", updateViewportWidth);
    const observer = typeof ResizeObserver === "undefined" || !rootRef.current
      ? null
      : new ResizeObserver(updateViewportWidth);
    if (observer && rootRef.current) observer.observe(rootRef.current);
    return () => {
      window.removeEventListener("resize", updateViewportWidth);
      observer?.disconnect();
    };
  }, []);

  // brief の購読はビュー1枚につき1本 (store 側が参照数で束ねる)。
  useEffect(() => connectLiveBriefStore(), []);
  useEffect(() => connectReportInboxStatusFeed(), []);

  // A mounted terminal reads its own screen until the dashboard covers it. Its question is read from here
  // only while there is one, so that opening the dashboard does not load the output of every pane.
  const displayedAskSessionKey = [...new Set([...chatColumnCards, ...observedCards]
    .filter((card) => (card.tab.agentKind === "claude" || card.tab.agentKind === "claude-codex")
      && card.seat?.kind !== "stopped" && !card.seat?.dormant
      && card.volatileMetadata?.ptyAlive !== false && card.telemetryHealth !== "ended")
    .filter((card) => askBySession[card.tab.sessionId]?.screen || waitsForAnswer(card.brief, card.attention) || !hasMountedTerminal(card.tab.sessionId))
    .map((card) => card.tab.sessionId))].join(",");
  // `telemetryHealth` also says ended when only the record cannot be read, so it does not count here.
  const endedAskSessionKey = cards.filter((card) => askBySession[card.tab.sessionId]?.screen
    && (card.seat?.kind === "stopped" || card.seat?.kind === "cut" || card.seat?.dormant || card.volatileMetadata?.ptyAlive === false))
    .map((card) => card.tab.sessionId).join(",");
  useEffect(() => {
    // Nobody is left to take the answer.
    for (const sessionId of endedAskSessionKey ? endedAskSessionKey.split(",") : []) {
      useAskQuestionStore.getState().clearScreen(sessionId, null);
    }
  }, [endedAskSessionKey]);
  const liveAskSessionKey = cards
    .filter((card) => card.tab.agentKind === "claude" || card.tab.agentKind === "claude-codex")
    .map((card) => card.tab.sessionId)
    .join(",");
  useEffect(() => {
    useAskQuestionStore.getState().pruneSessions(liveAskSessionKey ? liveAskSessionKey.split(",") : []);
    return watchAskQuestions(displayedAskSessionKey ? displayedAskSessionKey.split(",") : []);
  }, [displayedAskSessionKey, liveAskSessionKey]);

  // Reuse the dashboard's existing LiveBrief data. This only derives cards
  // from already-fetched events and never starts a separate poller.
  useEffect(() => reportInboxState.ingestLiveBriefs(Object.values(briefsBySession)), [briefsBySession, reportInboxState]);
  useEffect(() => {
    for (const [sessionId, events] of Object.entries(listEventsBySession)) {
      reportInboxState.ingestSemanticEvents(sessionId, events);
    }
  }, [listEventsBySession, reportInboxState]);
  useEffect(() => {
    if (viewState.sessionListCollapsed || !pendingSearchFocusRef.current) return;
    pendingSearchFocusRef.current = false;
    searchRef.current?.focus();
  }, [viewState.sessionListCollapsed]);

  // 意味イベントの取得は「表示中の全セッション (浅く)」+「開いている列 (深く)」。
  // 要対応 → 選択中 → 表示順、の優先で上限まで詰める。
  const visibleKey = useMemo(() => {
    const ids: string[] = [];
    const push = (id: string | null) => { if (id && !ids.includes(id)) ids.push(id); };
    for (const card of urgentCards) push(card.tab.sessionId);
    for (const card of chatColumnCards) push(card.tab.sessionId);
    for (const card of observedCards) push(card.tab.sessionId);
    return ids.slice(0, LIVE_EVENT_VISIBLE_LIMIT).join(",");
  }, [chatColumnCards, urgentCards, observedCards]);
  // 開いている列は全部深く取る (アクティブな 1 本だけだと、他の列は切り替えた
  // 時点の詳細スライスが残ったまま二度と更新されない)。
  const detailKey = useMemo(
    () => chatColumnCards.map((card) => card.tab.sessionId).join(","),
    [chatColumnCards],
  );
  useEffect(() => {
    syncDashboardEvents({
      selectedId: selectedSessionId,
      visibleIds: visibleKey ? visibleKey.split(",") : [],
      detailIds: detailKey ? detailKey.split(",") : [],
    });
  }, [detailKey, selectedSessionId, visibleKey]);
  // ビューを閉じたら両方止める (張り替えでは止めない)。
  useEffect(() => () => stopEventPolling(), []);
  // Web 列は livebrief に載らない (PTY を持たない)。開いている列のぶんだけ
  // ペインの webview を直接読んで会話を取る。
  const webColumnKey = useMemo(
    () => chatColumnCards.filter((card) => card.tab.type === "web" && !card.windowLabel).map((card) => card.tab.id).join(","),
    [chatColumnCards],
  );
  useEffect(() => {
    syncWebPaneTranscripts(webColumnKey ? webColumnKey.split(",") : []);
  }, [webColumnKey]);
  useEffect(() => () => stopWebPaneTranscriptPolling(), []);
  const webTranscripts = useWebPaneTranscriptStore((state) => state.byTab);
  // 介入の結果表示は開いている間だけのもの。次に開いたとき前回の結果が残っていると、
  // 古い成功で勝手にカードが送られる (自動選択移動) ので閉じたら捨てる。
  useEffect(() => () => useInterventionFeedbackStore.getState().reset(), []);

  // 介入が通ったら次の要対応へ送る。ただし打ちかけの下書きがあるうちは動かさない。
  const selectedDraft = useComposerStore((state) => (selectedSessionId ? state.draftBySession[selectedSessionId] ?? "" : ""));
  const selectedTargetKey = selectedCard?.brief ? targetKey(selectedCard.brief) : null;
  const selectedResult = useInterventionFeedbackStore((state) => (selectedTargetKey ? state.resultByTarget[selectedTargetKey] : undefined));
  const advancedResultRef = useRef<unknown>(undefined);
  useEffect(() => {
    if (!selectedResult || advancedResultRef.current === selectedResult) return;
    advancedResultRef.current = selectedResult;
    if (!isInterventionAccepted(selectedResult) || selectedDraft.trim()) return;
    const next = urgentCards.find((card) => card.tab.id !== selectedCard?.tab.id);
    if (next) viewState.setSelectedTabId(next.tab.id);
  }, [selectedCard, selectedDraft, selectedResult, urgentCards, viewState]);

  // This entry point belongs to QuestionCard, so command kind is determined by
  // the UI action rather than inferred from whatever the user later types.
  const focusComposerForColumn = useCallback((columnIndex: number, sessionId: string) => (questionBrief: DashboardCardModel["brief"]) => {
    viewState.setActiveChatColumn(columnIndex);
    if (sessionId) {
      useComposerStore.getState().beginAnswer(sessionId, questionBrief);
    }
    focusSessionInput(sessionId);
  }, [viewState, focusSessionInput]);
  const closeChatColumn = useCallback((index: number, slot: ChatSlot) => {
    if (closingColumn || reducedMotion) {
      viewState.removeChatColumn(index);
      return;
    }
    const openIndex = openChatColumnTabIds.indexOf(chatSlotId(slot));
    if (openIndex < 0) {
      viewState.removeChatColumn(index);
      return;
    }
    setClosingColumn({ slot, openIndex });
    viewState.removeChatColumn(index);
  }, [closingColumn, openChatColumnTabIds, reducedMotion, viewState]);
  const isChatColumnDropAtPoint = useCallback((x: number, y: number) => (
    isDashboardChatDropTarget(document.elementFromPoint(x, y))
  ), []);
  const insertChatColumnAtDropPreview = useCallback((tabId: string) => {
    const preview = usePaneDragStore.getState().dashboardChatDropPreview;
    const state = useDashboardViewStore.getState();
    const existingIndex = state.chatColumnTabIds.indexOf(tabId);
    const canOpen = existingIndex >= 0 || canOpenAdditionalChatColumn(
      state.chatColumnTabIds,
      state.chatColumnLimit,
      state.pinnedChatColumnTabIds,
      state.chatColumnTabIds[state.activeChatColumn] ?? null,
    );
    if (existingIndex < 0 && !canOpen) {
      setChatColumnCapPulse((pulse) => pulse + 1);
    }
    const index = existingIndex >= 0
      ? existingIndex
      : preview?.kind === "insert" ? preview.index : state.chatColumnTabIds.length;
    state.insertChatColumn(tabId, index);
  }, []);
  // Minimap drags keep pointer capture on their source. Receive only the
  // dashboard's semantic target in capture phase; layout D&D and composer @
  // drops continue through their existing receivers.
  useEffect(() => {
    const receiveMinimapChatDrop = (event: PointerEvent) => {
      const item = usePaneDragStore.getState().item;
      if (!item || item.surface !== "minimap" || item.kind !== "tab") return;
      if (!isChatColumnDropAtPoint(event.clientX, event.clientY)) return;
      insertChatColumnAtDropPreview(item.tabId);
    };
    window.addEventListener("pointerup", receiveMinimapChatDrop, true);
    return () => window.removeEventListener("pointerup", receiveMinimapChatDrop, true);
  }, [insertChatColumnAtDropPreview, isChatColumnDropAtPoint]);
  const beginDashboardListDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || usePaneDragStore.getState().item) return;
    const target = event.target as HTMLElement;
    if (target.closest("[data-dnd-ignore='true']")) return;
    const row = target.closest<HTMLElement>("[data-dashboard-row]");
    const tabId = row?.getAttribute("data-dashboard-row");
    const card = tabId ? cards.find((candidate) => candidate.tab.id === tabId) : undefined;
    if (!row || !card) return;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    let dragging = false;
    let dashboardTarget = false;
    const item = {
      kind: "tab" as const,
      workspaceId: card.workspaceId,
      paneId: card.paneId,
      tabId: card.tab.id,
      label: card.label,
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", cancel);
      try {
        if (row.hasPointerCapture(pointerId)) row.releasePointerCapture(pointerId);
      } catch {
        // Pointer capture is optional in embedded WebViews.
      }
      document.body.style.cursor = "";
    };
    const clear = () => {
      usePaneDragStore.getState().clearDrag();
      window.setTimeout(() => { suppressDashboardListClickRef.current = false; }, 0);
    };
    const move = (nativeEvent: PointerEvent) => {
      if (nativeEvent.pointerId !== pointerId) return;
      if (!dragging) {
        if (Math.hypot(nativeEvent.clientX - startX, nativeEvent.clientY - startY) < DASHBOARD_LIST_DRAG_THRESHOLD_PX) return;
        dragging = true;
        suppressDashboardListClickRef.current = true;
        try { row.setPointerCapture(pointerId); } catch { /* Window listeners remain authoritative. */ }
        document.body.style.cursor = "grabbing";
        usePaneDragStore.getState().beginDrag(item, { x: nativeEvent.clientX, y: nativeEvent.clientY });
      }
      nativeEvent.preventDefault();
      const dragStore = usePaneDragStore.getState();
      dragStore.moveDrag({ x: nativeEvent.clientX, y: nativeEvent.clientY });
      dashboardTarget = isChatColumnDropAtPoint(nativeEvent.clientX, nativeEvent.clientY);
      refreshDashboardChatDropPreview(item, { x: nativeEvent.clientX, y: nativeEvent.clientY });
      dragStore.setTarget(null);
    };
    const finish = (nativeEvent: PointerEvent) => {
      if (nativeEvent.pointerId !== pointerId) return;
      cleanup();
      if (!dragging) return;
      nativeEvent.preventDefault();
      if (dashboardTarget) insertChatColumnAtDropPreview(item.tabId);
      clear();
    };
    const cancel = () => {
      cleanup();
      if (dragging) clear();
    };
    const onKeyDown = (nativeEvent: KeyboardEvent) => {
      if (nativeEvent.key !== "Escape") return;
      nativeEvent.preventDefault();
      nativeEvent.stopPropagation();
      cancel();
    };
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", cancel);
  }, [cards, insertChatColumnAtDropPreview, isChatColumnDropAtPoint, refreshDashboardChatDropPreview]);
  const beginDashboardChatColumnDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>): boolean => {
    if (event.button !== 0 || !event.isPrimary || usePaneDragStore.getState().item) return false;
    const target = event.target as HTMLElement;
    if (target.closest("button, input, textarea, select, [data-dnd-ignore='true']")) return false;
    const handle = target.closest<HTMLElement>("[data-dashboard-column-drag-handle='true']");
    const tabId = handle?.closest<HTMLElement>("[data-dashboard-chat-column]")?.dataset.dashboardChatColumn;
    const from = tabId ? chatColumnTabIds.indexOf(tabId) : -1;
    const card = tabId && !isDashboardSpecialColumn(tabId)
      ? cards.find((candidate) => candidate.tab.id === tabId)
      : undefined;
    if (!handle || !tabId || from < 0 || (!card && !isDashboardSpecialColumn(tabId))) return false;

    // Let a click reach the header, but keep article's pointer activation from
    // firing before we know whether the gesture passes the drag threshold.
    event.stopPropagation();
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const item: PaneDragItem = {
      kind: "tab",
      workspaceId: card?.workspaceId ?? "",
      paneId: card?.paneId ?? "",
      tabId,
      label: card?.label
        ?? (isDashboardPreviewColumn(tabId) ? (viewState.previewColumn?.label ?? dashboardStrings.previewColumnTitle) : dashboardStrings.attentionTitle),
    };
    let dragging = false;
    let dashboardTarget = false;
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", cancel);
      try {
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      } catch {
        // Pointer capture is optional in embedded WebViews.
      }
      document.body.style.cursor = "";
    };
    const clear = () => {
      usePaneDragStore.getState().setDashboardChatDropPreview(null);
      setDraggedChatColumnTabId(null);
      window.setTimeout(() => { suppressDashboardListClickRef.current = false; }, 0);
    };
    const move = (nativeEvent: PointerEvent) => {
      if (nativeEvent.pointerId !== pointerId) return;
      if (!dragging) {
        if (Math.hypot(nativeEvent.clientX - startX, nativeEvent.clientY - startY) < DASHBOARD_LIST_DRAG_THRESHOLD_PX) return;
        dragging = true;
        suppressDashboardListClickRef.current = true;
        setDraggedChatColumnTabId(tabId);
        try { handle.setPointerCapture(pointerId); } catch { /* Window listeners remain authoritative. */ }
        document.body.style.cursor = "grabbing";
      }
      nativeEvent.preventDefault();
      dashboardTarget = isChatColumnDropAtPoint(nativeEvent.clientX, nativeEvent.clientY);
      refreshDashboardChatDropPreview(item, { x: nativeEvent.clientX, y: nativeEvent.clientY }, true);
    };
    const finish = (nativeEvent: PointerEvent) => {
      if (nativeEvent.pointerId !== pointerId) return;
      cleanup();
      if (!dragging) return;
      nativeEvent.preventDefault();
      const preview = usePaneDragStore.getState().dashboardChatDropPreview;
      if (dashboardTarget && preview?.kind === "insert") viewState.moveChatColumn(from, preview.index);
      clear();
    };
    const cancel = () => {
      cleanup();
      if (dragging) clear();
    };
    const onKeyDown = (nativeEvent: KeyboardEvent) => {
      if (nativeEvent.key !== "Escape") return;
      nativeEvent.preventDefault();
      nativeEvent.stopPropagation();
      cancel();
    };
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", cancel);
    return true;
  }, [cards, chatColumnTabIds, isChatColumnDropAtPoint, refreshDashboardChatDropPreview, viewState]);
  const beginDashboardPointerDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    clickedRowRef.current = null;
    if (beginDashboardChatColumnDrag(event)) return;
    beginDashboardListDrag(event);
  }, [beginDashboardChatColumnDrag, beginDashboardListDrag]);
  const suppressDashboardListClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!suppressDashboardListClickRef.current) return;
    if (!(event.target as HTMLElement).closest("[data-dashboard-row], [data-dashboard-column-drag-handle='true']")) return;
    event.preventDefault();
    event.stopPropagation();
  }, []);
  const reorderChatColumnFromHeader = useCallback((index: number, event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget || !event.altKey) return;
    if (event.key === "ArrowLeft" && index > 0) {
      event.preventDefault();
      event.stopPropagation();
      viewState.moveChatColumn(index, index - 1);
    } else if (event.key === "ArrowRight" && index < chatColumnTabIds.length - 1) {
      event.preventDefault();
      event.stopPropagation();
      viewState.moveChatColumn(index, index + 2);
    }
  }, [chatColumnTabIds.length, viewState]);
  const selectListRow = useCallback((tabId: string) => {
    // Mouse selection leaves focus on the dashboard so the list can unfreeze.
    // It must not arm the dashboard's Enter shortcut for the clicked tab.
    clickedRowRef.current = document.activeElement === rootRef.current ? tabId : null;
    setPreviewLauncherId(null);
    leaveTrial?.();
    viewState.selectConversation(tabId);
  }, [leaveTrial, viewState.selectConversation]);
  const focusColumn = useCallback((tabId: string) => {
    leaveTrial?.();
    viewState.focusChatColumn(tabId);
  }, [leaveTrial, viewState.focusChatColumn]);
  // Selecting a hidden column should reveal it even if it was active before the trial.
  const toggleVisibleColumn = leaveTrial ? focusColumn : viewState.toggleChatColumn;
  const selectFromMinimap = useCallback((tabId: string) => {
    if (viewState.query) viewState.setQuery("");
    toggleVisibleColumn(tabId);
    return useDashboardViewStore.getState().selectedTabId;
  }, [toggleVisibleColumn, viewState]);
  const cardForAttentionSession = useCallback((session: SessionRef) => cards.find((card) => (
    session.type === "pty"
      ? card.tab.sessionId === session.pty_session_id
      : card.metadata?.agentSessionId === session.logical_session_id || card.tab.agentSessionId === session.logical_session_id
  )), [cards]);
  const sessionForAttentionCard = useCallback((card: AttentionCard): SessionRef | null => {
    if (card.session) return card.session;
    if (card.primaryAction.type === "openSession" || card.primaryAction.type === "answerQuestion") return card.primaryAction.session;
    if (!card.workorderId) return null;
    const entry = Object.entries(contractsBySession).find(([, value]) => value?.workOrderId === card.workorderId);
    return entry ? { type: "pty", pty_session_id: entry[0] } : null;
  }, [contractsBySession]);
  const openAttentionSession = useCallback((session: SessionRef) => {
    const target = cardForAttentionSession(session);
    if (!target) throw new Error("attention session is unavailable");
    viewState.focusChatColumn(target.tab.id);
  }, [cardForAttentionSession, viewState]);
  const answerAttentionQuestion = useCallback((session: SessionRef) => {
    const target = cardForAttentionSession(session);
    if (!target) throw new Error("attention session is unavailable");
    viewState.focusChatColumn(target.tab.id);
    useComposerStore.getState().beginAnswer(target.tab.sessionId, target.brief);
    window.requestAnimationFrame(() => focusSessionInput(target.tab.sessionId));
  }, [cardForAttentionSession, viewState, focusSessionInput]);
  const openAttentionWorkOrder = useCallback((workOrderId: string) => {
    const entry = Object.entries(contractsBySession).find(([, value]) => value?.workOrderId === workOrderId);
    if (!entry) throw new Error("work order card is unavailable");
    const target = cards.find((card) => card.tab.sessionId === entry[0]);
    if (!target) throw new Error("work order session is unavailable");
    viewState.focusChatColumn(target.tab.id);
  }, [cards, contractsBySession, viewState]);
  const attentionActions = useMemo(() => ({
    sessionLabel: (card: AttentionCard) => {
      const session = sessionForAttentionCard(card);
      const target = session ? cardForAttentionSession(session) : undefined;
      if (target) return target.label;
      const fallback = session?.type === "pty" ? session.pty_session_id
        : session?.type === "logical" ? session.logical_session_id
          : card.workorderId ?? card.id;
      return fallback.length > 12 ? `${fallback.slice(0, 8)}…${fallback.slice(-3)}` : fallback;
    },
    openCardSession: (card: AttentionCard) => {
      const session = sessionForAttentionCard(card);
      if (!session) throw new Error("attention session is unavailable");
      return openAttentionSession(session);
    },
    openSession: openAttentionSession,
    answerQuestion: answerAttentionQuestion,
    retryWorkItem: (workOrderId: string) => workorderRetrySpawn(workOrderId).then(() => undefined),
    openWorkOrder: openAttentionWorkOrder,
  }), [answerAttentionQuestion, cardForAttentionSession, openAttentionSession, openAttentionWorkOrder, sessionForAttentionCard]);
  const selectQuestion = useCallback((tabId: string, sessionId: string) => {
    focusColumn(tabId);
    window.requestAnimationFrame(() => document.getElementById(`dashboard-question-${sessionId}`)?.scrollIntoView({ block: "nearest" }));
  }, [focusColumn]);
  useEffect(() => {
    if (canResizeMinimap || !resizeRef.current) return;
    resizeRef.current = null;
    setResizingMinimap(false);
  }, [canResizeMinimap]);
  const resizeMinimap = useCallback((width: number) => {
    if (canResizeMinimap) viewState.setMinimapWidth(width, viewportWidth);
  }, [canResizeMinimap, viewState.setMinimapWidth, viewportWidth]);
  const beginMinimapResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canResizeMinimap || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    resizeRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: minimapWidth };
    setResizingMinimap(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is unavailable in a few embedded WebViews; pointer
      // events still reach the separator while it remains under the pointer.
    }
  }, [canResizeMinimap, minimapWidth]);
  const moveMinimapResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = resizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    resizeMinimap(drag.startWidth + drag.startX - event.clientX);
  }, [resizeMinimap]);
  const endMinimapResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (resizeRef.current?.pointerId !== event.pointerId) return;
    resizeRef.current = null;
    setResizingMinimap(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // The browser can release capture before pointerup/cancel is delivered.
    }
  }, []);
  const resizeMinimapByKeyboard = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!canResizeMinimap) return;
    const step = event.shiftKey ? 32 : 16;
    const next = event.key === "ArrowLeft" ? minimapWidth + step
      : event.key === "ArrowRight" ? minimapWidth - step
        : event.key === "Home" ? DASHBOARD_MINIMAP_MIN_WIDTH
          : event.key === "End" ? minimapMaxWidth
            : null;
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    resizeMinimap(next);
  }, [canResizeMinimap, minimapMaxWidth, minimapWidth, resizeMinimap]);

  const jumpToCard = useCallback((card: Pick<DashboardCardModel, "workspaceId" | "paneId" | "tab" | "windowLabel">, inTerminal = false) => {
    if (card.windowLabel) {
      if (card.windowLabel !== windowLabel()) {
        void openSessionInWindow(card.windowLabel, card.tab.sessionId, ...(inTerminal ? [true] as const : [])).catch(() => {
          useToastStore.getState().pushToast(dashboardStrings.attentionActionFailed, "error");
        });
      }
      return;
    }
    jumpingToTab.current = true;
    jumpToPaneTab(card);
    // The setup screen keeps its fields, but would stay in front of the tab.
    useUiStore.getState().setWorkspaceSetupVisible(false);
    onClose();
  }, [onClose]);
  const jumpToTabId = useCallback((workspaceId: string, paneId: string, tabId: string) => {
    const workspace = workspaces.find((candidate) => candidate.id === workspaceId);
    const pane = workspace?.panes.find((candidate) => candidate.id === paneId);
    const tab = pane?.tabs.find((candidate) => candidate.id === tabId);
    if (!tab) return;
    jumpToCard({ workspaceId, paneId, tab });
  }, [jumpToCard, workspaces]);

  const focusActiveChatColumnHeader = useCallback(() => {
    const tabId = useDashboardViewStore.getState().chatColumnTabIds[
      useDashboardViewStore.getState().activeChatColumn
    ];
    const column = tabId
      ? Array.from(chatColumnsRef.current?.querySelectorAll<HTMLElement>("[data-dashboard-chat-column]") ?? [])
        .find((element) => element.dataset.dashboardChatColumn === tabId)
      : undefined;
    (column?.querySelector<HTMLElement>("header") ?? rootRef.current)?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const actions = useKeybindingStore.getState().getActionsForEvent(event);
      // The toggle is AppShell's to handle; let it pass untouched. Reading it
      // from the bindings keeps it right on macOS, where the keys are ⇧⌘G.
      if (actions.includes("dashboard.open")) return;
      const target = event.target as HTMLElement | null;
      const numberKey = plainDigit(event);
      if (leaveTrial) {
        if (event.isComposing || event.keyCode === 229) return;
        const overlayAnswer = yourTurnCard && numberKey
          && target?.closest?.(".cmux-your-turn-overlay [data-dashboard-question]");
        if (event.key !== "Escape" && !overlayAnswer) return;
      }
      if (target?.closest?.("[data-launcher-pane], [data-history-palette], [aria-modal=true]")) return;
      if (event.key === "Escape" && target?.closest?.(".cmux-dashboard-chat-actions[data-open=true]")) return;
      if (!leaveTrial && !isEditableTarget(target)) {
        const columnAction = actions.find((action) => action.startsWith("dashboard.column."));
        if (columnAction) {
          event.preventDefault();
          event.stopPropagation();
          const tabIds = viewState.chatColumnTabIds;
          const activeIndex = tabIds.length
            ? Math.max(0, Math.min(tabIds.length - 1, viewState.activeChatColumn))
            : 0;
          if (columnAction === "dashboard.column.prev" && tabIds.length) {
            viewState.setActiveChatColumn(Math.max(0, activeIndex - 1));
            queueMicrotask(focusActiveChatColumnHeader);
          } else if (columnAction === "dashboard.column.next" && tabIds.length) {
            viewState.setActiveChatColumn(Math.min(tabIds.length - 1, activeIndex + 1));
            queueMicrotask(focusActiveChatColumnHeader);
          } else if (columnAction === "dashboard.column.close" && tabIds.length) {
            const tabId = tabIds[activeIndex]!;
            if (isDashboardInboxColumn(tabId)) {
              closeChatColumn(activeIndex, { kind: "inbox" });
            } else if (isDashboardPreviewColumn(tabId)) {
              closeChatColumn(activeIndex, { kind: "preview" });
            } else {
              const card = cards.find((item) => item.tab.id === tabId);
              if (card) closeChatColumn(activeIndex, { kind: "chat", card });
              else viewState.removeChatColumn(activeIndex);
            }
            queueMicrotask(focusActiveChatColumnHeader);
          } else if (columnAction === "dashboard.column.pin") {
            const tabId = tabIds[activeIndex];
            if (tabId) viewState.toggleChatColumnPin(tabId);
          }
          return;
        }
      }
      // Only the column options menu owns navigation keys; transcript folds keep dashboard shortcuts.
      const menu = typeof target?.closest === "function"
        ? target.closest<HTMLDetailsElement>(".cmux-dashboard-column-options")
        : null;
      if (!event.altKey && !event.ctrlKey && !event.metaKey && menu && (event.key !== "Escape" || menu.open)) {
        dashboardMenuKeys(event, menu);
        return;
      }
      if (leaveTrial && event.key === "Escape" && !isEditableTarget(target)) {
        event.preventDefault();
        event.stopPropagation();
        if (yourTurnCard) useDashboardViewStore.setState({ yourTurnTabId: null });
        else leaveTrial();
        rootRef.current?.focus();
        return;
      }
      const interactive = target instanceof HTMLButtonElement || target instanceof HTMLSelectElement || Boolean(typeof target?.closest === "function" && target.closest("button, select, [data-livebrief-interactive='true']"));
      const activatesInlineControl = ["Enter", " "].includes(event.key)
        && typeof target?.closest === "function" && Boolean(target.closest("summary, a[href]"));
      const editable = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || Boolean(target?.isContentEditable) || interactive || activatesInlineControl;
      const askQuestionTarget = typeof target?.closest === "function"
        ? target.closest<HTMLElement>("[data-ask-question-session]")
        : null;
      const askShortcutSessionId = askQuestionTarget?.dataset.askQuestionSession;
      const askShortcutCard = askShortcutSessionId
        ? cards.find((card) => card.tab.sessionId === askShortcutSessionId)
        : undefined;
      const allowAskQuestionShortcut = Boolean(
        askShortcutCard
        && askQuestionTarget
        && (!editable || askQuestionTarget.contains(target)),
      );
      if (numberKey > 0 && askShortcutCard && allowAskQuestionShortcut) {
        if (answerWithDigit(askShortcutCard.tab.sessionId, numberKey)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }
      const questionSession = target?.closest?.<HTMLElement>("[data-dashboard-question]")?.dataset.dashboardQuestion;
      if (questionSession && !askQuestionTarget && numberKey > 0) {
        const store = useLiveBriefStore.getState();
        const brief = store.briefsBySession[questionSession];
        const model = questionModel(brief, store.eventsBySession[questionSession] ?? store.listEventsBySession[questionSession]);
        const option = model?.canSend && model.options.length <= NUMBER_KEYS.length ? model.options[numberKey - 1] : undefined;
        if (option) {
          event.preventDefault();
          event.stopPropagation();
          void chooseOption(brief, option.id);
        }
        return;
      }
      const delta = event.key === "j" || event.key === "ArrowDown" ? 1 : event.key === "k" || event.key === "ArrowUp" ? -1 : 0;
      const focusedRow = !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey
        ? target?.closest?.(".cmux-dash-row-title")?.closest<HTMLElement>("[data-dashboard-row]") : null;
      const focusedLine = !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey
        ? target?.closest?.<HTMLElement>(".cmux-dash-list-finished") : null;
      const rowShortcut = focusedRow && (delta || event.key === "Escape" || event.key === "/"
        || (event.key === "Tab" && !event.shiftKey)
        || (event.key === "Enter" && focusedRow.dataset.dashboardRow === selectedCard?.tab.id))
        // Enter, Space and Tab stay the button's own.
        || focusedLine && (delta || event.key === "Escape" || event.key === "/");
      if ((editable && !rowShortcut) || questionSession || askQuestionTarget) {
        if (event.isComposing) return;
        if (event.key === "Escape" && viewState.query) {
          event.preventDefault();
          event.stopPropagation();
          viewState.setQuery("");
          rootRef.current?.focus();
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === "/") {
        event.preventDefault();
        event.stopPropagation();
        if (viewState.sessionListCollapsed) {
          pendingSearchFocusRef.current = true;
          viewState.toggleSessionListCollapsed();
          return;
        }
        searchRef.current?.focus();
        return;
      }
      if (event.key === "Enter" && selectedCard) {
        event.preventDefault();
        event.stopPropagation();
        if (target === rootRef.current && clickedRowRef.current === selectedCard.tab.id) return;
        jumpToCard(selectedCard);
        return;
      }
      const selectRow = (id: string) => {
        clickedRowRef.current = null;
        viewState.setSelectedTabId(id);
        // A full set of pinned columns can reject the selection.
        if (useDashboardViewStore.getState().selectedTabId !== id) return;
        // After a mouse click the dashboard itself owns the next arrow key.
        setPreviewLauncherId(cards.some(card => card.tab.id === id && card.tab.type === "launcher") ? id : null);
        if (!(focusedRow || focusedLine)) return;
        const rows = rootRef.current?.querySelectorAll<HTMLElement>("[data-dashboard-row]");
        Array.from(rows ?? []).find(row => row.dataset.dashboardRow === id)?.querySelector<HTMLButtonElement>(".cmux-dash-row-title")?.focus();
      };
      if (event.key === "Tab") {
        // Allow keyboard focus to continue from the splitter to the minimap toggle.
        if (!urgentCards.length || (target instanceof HTMLElement && target.hasAttribute("data-dashboard-resizer"))) return;
        if (event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && target === rootRef.current) {
          const toggle = rootRef.current?.querySelector<HTMLButtonElement>("[data-minimap-toggle]");
          if (toggle) {
            event.preventDefault();
            event.stopPropagation();
            toggle.focus();
            return;
          }
        }
        event.preventDefault();
        event.stopPropagation();
        const index = selectedCard ? urgentCards.findIndex((card) => card.tab.id === selectedCard.tab.id) : -1;
        selectRow(urgentCards[(index + 1 + urgentCards.length) % urgentCards.length].tab.id);
        return;
      }
      // A collapsed list hides its lines.
      const stops = viewState.sessionListCollapsed ? listOrder.stops.filter(stop => stop.line === undefined) : listOrder.stops;
      if (delta && stops.length) {
        event.preventDefault();
        event.stopPropagation();
        const current = focusedRow?.dataset.dashboardRow ?? selectedCard?.tab.id;
        const index = stops.findIndex(stop => focusedLine
          ? stop.line === focusedLine.dataset.finishedSection : stop.id === current);
        const next = stops[index < 0 ? (delta > 0 ? 0 : stops.length - 1) : (index + delta + stops.length) % stops.length];
        if (next.id !== undefined) selectRow(next.id);
        else Array.from(rootRef.current?.querySelectorAll<HTMLElement>(".cmux-dash-list-finished") ?? [])
          .find(line => line.dataset.finishedSection === next.line)?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [cards, onClose, closeChatColumn, focusActiveChatColumnHeader, jumpToCard, selectedCard, urgentCards, viewState, listOrder.stops, leaveTrial, yourTurnCard]);

  const clearDone = () => {
    for (const card of clearableCards) {
      if (card.attention?.attentionId) {
        useSessionAttentionStore.getState().markSeen(card.tab.id, card.attention.attentionId);
      }
    }
    const shown = clearableCards.flatMap(({ tab, seat, attention }) => seat?.turn_ended_at == null ? [] : [{
      sessionId: tab.sessionId, reply: { turn_ended_at: seat.turn_ended_at, attention_id: attention?.attentionId ?? null },
    }]);
    void (async () => markSeatsOpened(shown.map(item => item.sessionId), shown.map(item => item.reply)))().catch((error: unknown) => {
      console.warn("[mycmux] could not mark the replies as read:", error);
    });
  };
  const listControls = {
    query: viewState.query,
    searchInputRef: searchRef,
    onQueryChange: viewState.setQuery,
    onListFocusChange: setListFocused,
    onClose,
    clearDoneCount: clearableCards.length,
    onClearDone: clearDone,
    filteredSummary: filterActive ? dashboardStrings.filteredSummary(filteredCards.length, cards.length) : null,
    attentionOpen,
    onOpenAttention: () => toggleVisibleColumn(DASHBOARD_INBOX_COLUMN_ID),
    openTabIds: openSessionTabIds,
  } as const;

  return <div ref={rootRef} tabIndex={-1} role="region" aria-label={dashboardStrings.viewAriaLabel} className="cmux-dashboard-view"
    data-dashboard-background={wallpaper.enabled || undefined} data-dashboard-ink={wallpaper.adjustInk || undefined} data-dashboard-thin={wallpaper.thin}
    onBlur={event => { if (event.target === event.currentTarget) clickedRowRef.current = null; }}
    style={wallpaper.style} onPointerDownCapture={beginDashboardPointerDrag} onClickCapture={suppressDashboardListClick}>
    {yourTurnCard ? <section className="cmux-your-turn-overlay" aria-label={`あなたの番 — ${yourTurnCard.label}`}>
      <div className="cmux-your-turn-overlay-head"><strong>{yourTurnCard.label} {yourTurnWords ? <DashboardStatusMark showUnknown state={yourTurnWords.mark} label={yourTurnWords.label} title={yourTurnWords.hint ?? undefined} /> : null}</strong>
        <DashboardIconButton icon={ArrowLeft} label="一覧に戻る" className="cmux-your-turn" onClick={() => useDashboardViewStore.setState({ yourTurnTabId: null })} /></div>
      {yourTurnAnswered ? null : <QuestionCard brief={yourTurnCard.brief} events={eventsBySession[yourTurnCard.tab.sessionId]}
        targetLabel={yourTurnCard.label} sessionId={yourTurnCard.tab.sessionId} attention={yourTurnCard.attention}
        onFocusComposer={(brief) => {
          useComposerStore.getState().beginAnswer(yourTurnCard.tab.sessionId, brief);
          yourTurnComposerRef.current?.focus();
        }}
        onTerminal={() => {
          if (!yourTurnCard.windowLabel || yourTurnCard.windowLabel === windowLabel()) beginTerminalVisit(yourTurnCard.tab.id, yourTurnCard.tab.sessionId);
          jumpToCard(yourTurnCard, true);
        }} />}
      <ReplyComposer card={yourTurnCard} inputRef={yourTurnComposerRef} mentionTargets={cards}
        questionActive={!yourTurnAnswered && yourTurnCard.telemetryHealth !== "ended" && Boolean(askBySession[yourTurnCard.tab.sessionId]?.screen
          ?? questionModel(yourTurnCard.brief, eventsBySession[yourTurnCard.tab.sessionId], yourTurnCard.attention))} />
    </section> : null}
    <div className="cmux-dashboard-toolbar">
      <strong>{dashboardStrings.buttonTitle}</strong>
      <DashboardIconButton icon={ArrowLeft} label={dashboardStrings.backToSession} onClick={onClose} />
      <details className="cmux-dashboard-column-options" onKeyDown={dashboardMenuKeys} onToggle={event => syncDashboardMenuPopup(event.currentTarget)}>
        <summary aria-label="表示" title="表示"><SlidersHorizontal aria-hidden="true" /></summary>
        <div className="cmux-dashboard-column-limit" data-dashboard-menu-popup="true">
          {!isDetachedDashboardHost() ? <WatchStatusRow now={now} /> : null}
          <div role="group" aria-label={dashboardStrings.chatColumnLimitGroupLabel} className="cmux-dashboard-column-choice-group">
            <strong>{dashboardStrings.chatColumnLimitGroupLabel}</strong>
            {CHAT_COLUMN_LIMIT_CHOICES.map((limit) => <button
              key={limit}
              type="button"
              aria-label={dashboardStrings.chatColumnLimitButtonLabel(limit)}
              aria-pressed={viewState.chatColumnLimit === limit}
              data-dashboard-column-limit={limit}
              onClick={() => viewState.setChatColumnLimit(limit)}
            >{limit}</button>)}
          </div>
        </div>
      </details>
    </div>
    <AskStrip items={askedInColumn ? askItems.filter(item => item.tabId !== activeColumnTabId) : askItems}
      onSelect={(item) => selectQuestion(item.tabId, item.sessionId)} />
    <div
      className="cmux-dashboard-shell"
      data-list-collapsed={viewState.sessionListCollapsed ? "true" : "false"}
      data-minimap-collapsed={viewState.minimapCollapsed ? "true" : "false"}
      data-dashboard-compact={compact ? "true" : "false"}
      style={{
        "--dashboard-minimap-width": `${minimapWidth}px`,
        "--dashboard-session-list-width": `${sessionListWidth}px`,
      } as CSSProperties}
    >
      <DashboardSessionList
        {...listControls}
        attentionCount={needsHumanCards(cards).length}
        mode={listOrder.mode}
        onModeChange={listOrder.changeMode}
        sections={listOrder.sections}
        replacedLauncherId={listOrder.launcherBefore(viewState.selectedTabId)}
        onToggleFinished={listOrder.toggleFinished}
        hideWorkspaceBadge={false}
        selectedTabId={selectedCard?.tab.id ?? null}
        now={now}
        onSelect={selectListRow}
        onJump={jumpToCard}
        onHoverChange={setListHovered}
        collapsed={viewState.sessionListCollapsed}
        onToggleCollapsed={() => {
          if (!viewState.sessionListCollapsed) setListHovered(false);
          viewState.toggleSessionListCollapsed();
        }}
      />
      <section data-dashboard-center="true" className="cmux-dashboard-chat-pane" style={{ minWidth: viewState.minimapCollapsed && viewState.sessionListCollapsed ? `min(${DASHBOARD_CHAT_MIN_WIDTH}px, 100% - ${minimapWidth + sessionListWidth}px)` : DASHBOARD_CHAT_MIN_WIDTH }}>
        {trial && trial.tabs.length > 0 && <div className="trial-dashboard-tabs" role="group" aria-label="会話のタブ">
          {activeTrialTab && <button type="button" onClick={() => trial.select()}>一覧の会話へ戻る</button>}
          {trial.tabs.map(tab => <button type="button" key={tab.tabId}
            data-dashboard-trial-tab={tab.tabId} aria-pressed={tab.tabId === activeTrialTab?.tabId}
            onClick={() => trial.select(tab.tabId)}>
            {trialTabName(trial.tabs, tab)}
          </button>)}
        </div>}
        {activeTrialTab && <TrialConversation key={activeTrialTab.tabId} tab={activeTrialTab} placement="dashboard" />}
        <div className="cmux-dashboard-chat-columns-shell" {...(activeTrialTab ? { hidden: true, style: { display: "none" } } : {})}>
          <div
            ref={chatColumnsRef}
            onScroll={(event) => { if (event.target === event.currentTarget) scheduleCompactColumnSelection(); }}
            className="cmux-dashboard-chat-columns"
            data-dashboard-chat-drop-target="true"
            data-visible-columns={chatColumnSlots.length}
            data-dashboard-chat-drop-preview={dashboardChatDropPreview?.kind}
            data-dashboard-chat-cap-pulse={chatColumnCapPulse > 0 && !reducedMotion ? chatColumnCapPulse : undefined}
            style={{ "--dashboard-chat-columns": Math.max(chatColumnSlots.length, 1) } as CSSProperties}
          >
            {renderedChatColumns.length === 0 && <div className="cmux-dashboard-chat-columns-empty">{dashboardStrings.chatColumnsEmpty}</div>}
            {renderedChatColumns.map((slot) => {
              const slotId = chatSlotId(slot);
              const index = chatColumnTabIds.indexOf(slotId);
              const motion = closingColumn && chatSlotId(closingColumn.slot) === slotId
                ? "exit"
                : closingColumn
                  ? "expand"
                  : columnMotion
                    ? slotId === columnMotion.tabId ? "enter" : "resize"
                    : null;
              const columnColor = chatColumnColor(index);
              if (slot.kind === "preview") {
                const preview = viewState.previewColumn;
                const previewTitle = preview?.label ?? dashboardStrings.previewColumnTitle;
                return <article
                  key={slotId}
                  ref={registerPreviewFocusOwner}
                  data-dashboard-chat-column={slotId}
                  data-dashboard-chat-column-motion={motion ?? "idle"}
                  data-active={index === activeChatColumn ? "true" : "false"}
                  data-dashboard-chat-drop-target="true"
                  className={`cmux-dashboard-chat-column${index === activeChatColumn ? " is-active" : ""}${slotId === draggedChatColumnTabId ? " is-drag-source" : ""}${dashboardChatDropPreview?.kind === "existing" && dashboardChatDropPreview.tabId === slotId ? " is-drop-existing" : ""}${motion ? ` is-${motion}` : ""}`}
                  onPointerDown={() => viewState.setActiveChatColumn(index)}
                >
                  <header
                    className="cmux-dashboard-chat-header"
                    data-dashboard-column-drag-handle="true"
                    tabIndex={0}
                    role="group"
                    aria-label={`${previewTitle} の列。Alt+左矢印またはAlt+右矢印で並べ替え`}
                    style={columnColor ? { "--cmux-chat-column-color": columnColor } as CSSProperties : undefined}
                    onClick={() => viewState.setActiveChatColumn(index)}
                    onKeyDown={(event) => reorderChatColumnFromHeader(index, event)}
                  >
                    <span className="cmux-dashboard-chat-color" aria-hidden="true" />
                    <strong title={previewTitle} aria-label={previewTitle}>{previewTitle}</strong>
                    <button
                      type="button"
                      data-dashboard-chat-column-pin={slotId}
                      className="cmux-dashboard-chat-header-action"
                      aria-pressed={viewState.pinnedChatColumnTabIds.includes(slotId)}
                      aria-label={viewState.pinnedChatColumnTabIds.includes(slotId) ? dashboardStrings.chatColumnUnpinAriaLabel : dashboardStrings.chatColumnPinAriaLabel}
                      title={viewState.pinnedChatColumnTabIds.includes(slotId) ? dashboardStrings.chatColumnUnpinAriaLabel : dashboardStrings.chatColumnPinAriaLabel}
                      onClick={(event) => { event.stopPropagation(); viewState.toggleChatColumnPin(slotId); }}
                    >{viewState.pinnedChatColumnTabIds.includes(slotId) ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}</button>
                    <button type="button" data-dashboard-chat-column-close={slotId} className="cmux-dashboard-chat-column-close" aria-label={`${previewTitle} を閉じる`} title={`${previewTitle} を閉じる`} onClick={(event) => { event.stopPropagation(); closeChatColumn(index, slot); }}><X aria-hidden="true" /></button>
                  </header>
                  <div className="cmux-dashboard-chat-column-body" data-dashboard-preview-column="true">
                    {preview ? <ErrorBoundary>
                      <BrowserPane
                        isDashboardPreview
                        htmlPath={preview.htmlPath}
                        sourcePath={preview.sourcePath}
                        sourceKind={preview.sourceKind}
                        previewPath={preview.previewPath}
                        reloadKey={preview.reloadKey}
                        isDirty={preview.isDirty}
                        onDirtyChange={viewState.setPreviewDirty}
                        onSaved={viewState.applyPreviewSaved}
                      />
                    </ErrorBoundary> : null}
                  </div>
                </article>;
              }
              if (slot.kind === "inbox") {
                return <article
                  onFocusCapture={() => viewState.setActiveChatColumn(index)}
                  key={slotId}
                  data-dashboard-chat-column={slotId}
                  data-dashboard-chat-column-motion={motion ?? "idle"}
                  data-active={index === activeChatColumn ? "true" : "false"}
                  data-dashboard-chat-drop-target="true"
                  className={`cmux-dashboard-chat-column${index === activeChatColumn ? " is-active" : ""}${slotId === draggedChatColumnTabId ? " is-drag-source" : ""}${dashboardChatDropPreview?.kind === "existing" && dashboardChatDropPreview.tabId === slotId ? " is-drop-existing" : ""}${motion ? ` is-${motion}` : ""}`}
                  onPointerDown={() => viewState.setActiveChatColumn(index)}
                >
                  <header
                    className="cmux-dashboard-chat-header"
                    data-dashboard-column-drag-handle="true"
                    tabIndex={0}
                    role="group"
                    aria-label={`${dashboardStrings.attentionTitle} の列。Alt+左矢印またはAlt+右矢印で並べ替え`}
                    style={columnColor ? { "--cmux-chat-column-color": columnColor } as CSSProperties : undefined}
                    onClick={() => viewState.setActiveChatColumn(index)}
                    onKeyDown={(event) => reorderChatColumnFromHeader(index, event)}
                  >
                    <span className="cmux-dashboard-chat-color" aria-hidden="true" />
                    <strong title={dashboardStrings.attentionTitle} aria-label={dashboardStrings.attentionTitle} />
                    <button
                      type="button"
                      data-dashboard-chat-column-pin={slotId}
                      className="cmux-dashboard-chat-header-action"
                      aria-pressed={viewState.pinnedChatColumnTabIds.includes(slotId)}
                      aria-label={viewState.pinnedChatColumnTabIds.includes(slotId) ? dashboardStrings.chatColumnUnpinAriaLabel : dashboardStrings.chatColumnPinAriaLabel}
                      title={viewState.pinnedChatColumnTabIds.includes(slotId) ? dashboardStrings.chatColumnUnpinAriaLabel : dashboardStrings.chatColumnPinAriaLabel}
                      onClick={(event) => { event.stopPropagation(); viewState.toggleChatColumnPin(slotId); }}
                    >{viewState.pinnedChatColumnTabIds.includes(slotId) ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}</button>
                    <button type="button" data-dashboard-chat-column-close={slotId} className="cmux-dashboard-chat-column-close" aria-label={`${dashboardStrings.attentionTitle} を閉じる`} title={`${dashboardStrings.attentionTitle} を閉じる`} onClick={(event) => { event.stopPropagation(); closeChatColumn(index, slot); }}><X aria-hidden="true" /></button>
                  </header>
                  <div className="cmux-dashboard-chat-column-body" data-dashboard-inbox-column="true">
                    <PausedWorkOrders />
                    <ReportList />
                    <AttentionCards {...attentionActions} sessions={attentionFactSources} />
                  </div>
                  {motion !== "exit" &&
                    <ColumnComposer card={null} cards={cards} active={!activeTrialTab && index === activeChatColumn} />}
                </article>;
              }
              const { card } = slot;
              const events = eventsBySession[card.tab.sessionId];
              const webTranscript = card.tab.type === "web"
                ? webPaneTranscriptEntry(webTranscripts, card.tab.id)
                : null;
              const columnEvents = webTranscript
                ? webTranscript.events
                : events ?? listEventsBySession[card.tab.sessionId] ?? [];
              const shell = (card.tab.type == null || card.tab.type === "terminal") && !isAgentCard(card)
                && !card.tab.agentKind && !card.metadata?.agentKind && !card.brief?.agentKind
                && !card.tab.agentSessionId && !card.tab.claudeSessionId && !card.metadata?.agentSessionId
                && !card.brief?.agentSessionId && !columnEvents.length;
              const mode = previewLauncherId === card.tab.id ? "launcherPreview" : shell ? "shell" : null;
              const column = <ChatColumn
                card={card}
                covered={Boolean(activeTrialTab || yourTurnCard)}
                events={columnEvents}
                now={now}
                active={index === activeChatColumn}
                columnColor={columnColor}
                pinned={viewState.pinnedChatColumnTabIds.includes(card.tab.id)}
                dragging={card.tab.id === draggedChatColumnTabId}
                dropPreview={dashboardChatDropPreview?.kind === "existing" && dashboardChatDropPreview.tabId === card.tab.id}
                motion={motion}
                targetEventId={viewState.highlightedEventId}
                targetEventRequest={viewState.highlightedEventRequest}
                syntheticSource={null}
                onActivate={() => viewState.setActiveChatColumn(index)}
                onTogglePin={() => viewState.toggleChatColumnPin(card.tab.id)}
                onClose={() => closeChatColumn(index, slot)}
                onFocusComposer={focusComposerForColumn(index, card.tab.sessionId)}
                onLauncherReplaced={listOrder.onLauncherReplaced}
                composer={motion !== "exit" && tabRole(card.tab) === "seat"
                  && yourTurnCard?.tab.sessionId !== card.tab.sessionId
                  ? <ColumnComposer card={card} cards={cards} active={!activeTrialTab && index === activeChatColumn}
                      questionActive={card.telemetryHealth !== "ended"
                        && Boolean(askBySession[card.tab.sessionId]?.screen ?? questionModel(card.brief, columnEvents, card.attention))} />
                  : null}
                onJump={(inTerminal) => jumpToCard(card, inTerminal)}
                onReorderKeyDown={(event) => reorderChatColumnFromHeader(index, event)}
                onPreviewArtifact={viewState.openOrReloadPreviewColumn}
                webTranscript={webTranscript}
                onRefreshWebTranscript={webTranscript && !card.windowLabel
                  ? () => void useWebPaneTranscriptStore.getState().refresh(card.tab.id)
                  : undefined}
                detailLoaded={webTranscript
                  ? webTranscript.fetchedAt != null
                  : eventsFetchedAtBySession[card.tab.sessionId] != null}
              />;
              return <DashboardColumnContext.Provider key={card.tab.id} value={mode}>{column}</DashboardColumnContext.Provider>;
            })}
            {dashboardChatDropPreview?.kind === "insert" ? <span className="cmux-dashboard-chat-drop-indicator" aria-hidden="true" data-dashboard-chat-insert-index={dashboardChatDropPreview.index} style={{ left: dashboardChatDropPreview.offsetX }} /> : null}
            {dashboardChatDropPreview?.kind === "full" ? <span className="cmux-dashboard-chat-drop-capped" role="img" aria-label={dashboardStrings.chatColumnCapLabel(viewState.chatColumnLimit)} title={dashboardStrings.chatColumnCapLabel(viewState.chatColumnLimit)}>{viewState.chatColumnLimit}</span> : null}
          </div>
        </div>
      </section>
      {!viewState.minimapCollapsed && <div
        data-dashboard-resizer="true"
        className={`cmux-dashboard-minimap-resizer${resizingMinimap ? " is-resizing" : ""}`}
        role="separator"
        tabIndex={canResizeMinimap ? 0 : -1}
        aria-label={dashboardStrings.layoutMinimapResizeTitle}
        aria-disabled={!canResizeMinimap || undefined}
        title={canResizeMinimap ? dashboardStrings.layoutMinimapResizeTitle : dashboardStrings.layoutMinimapResizeBlocked}
        aria-orientation="vertical"
        aria-valuemin={DASHBOARD_MINIMAP_MIN_WIDTH}
        aria-valuemax={minimapMaxWidth}
        aria-valuenow={minimapWidth}
        onPointerDown={beginMinimapResize}
        onPointerMove={moveMinimapResize}
        onPointerUp={endMinimapResize}
        onPointerCancel={endMinimapResize}
        onLostPointerCapture={endMinimapResize}
        onKeyDown={resizeMinimapByKeyboard}
      />}
      <aside className="cmux-dashboard-right-pane">
        <LayoutMinimapPanel
          collapsed={viewState.minimapCollapsed}
          onToggleCollapsed={viewState.toggleMinimapCollapsed}
          workspaces={workspaces}
          displayStateByTabId={minimapDisplayStateByTabId}
          selectedTabId={isDashboardSpecialColumn(viewState.selectedTabId) ? null : viewState.selectedTabId}
          openTabIds={chatColumnTabIds}
          activePaneSessionId={activePaneSessionId}
          onSelect={selectFromMinimap}
          onJump={jumpToTabId}
        />
      </aside>
    </div>
  </div>;
}

function TrialDashboardView(props: { onClose: () => void }) {
  useTrialWindow();
  const tabs = useTrialTabs();
  const tabId = useTrialConversationStore(state => state.dashboardTabId);
  return <DashboardView {...props} trial={{
    tabs, active: tabs.find(tab => tab.tabId === tabId), select: selectTrialDashboardTab,
  }} />;
}

const BootDashboardView = trialUiEnabled ? TrialDashboardView : DashboardView;
export { BootDashboardView as DashboardView };
