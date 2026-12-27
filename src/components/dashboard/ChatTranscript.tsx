import { activityAgeMs } from "../../lib/activityAge";
import { ConversationActions, ConversationJumps, useConversationBottom, useDashboardSend } from "./DashboardChatNavigation";
import { TrialTranscript, type TrialTranscriptProps } from "./TrialTranscript";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { ArrowUpToLine, ChevronDown, ChevronUp } from "lucide-react";
import { DashboardStatusLabel, DashboardUiScope } from "./DashboardUi";
import { DashboardColumnContext } from "./dashboardColumnContext";
import { DashboardTerminalTab } from "./DashboardTerminalTab";
import type { SemanticEventEnvelope, TranscriptDescriptor } from "../../lib/livebrief";
import type { TranscriptHistoryReader } from "../../stores/transcriptHistoryStore";
import { ArchiveTranscript, type ArchiveTranscriptProps } from "./ArchiveTranscript";
import { visibleUserText } from "./archiveUserMessage";
import { atTranscriptBottom, useTranscriptScrollIntent } from "./useTranscriptScrollIntent";
import { labelsMatch } from "../terminal/terminalTurnChipState";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { DashboardLinkedText, type DashboardLinkContext } from "./DashboardLinkedText";
import { tidyToolOutput } from "../../lib/toolOutputTidy";
import { reportToolDisclosureEvictions } from "../../lib/terminalDiagnostics";
import { ToolOutputNote } from "./ToolOutputText";
import { MarkdownView } from "./MarkdownView";
import {
  toChatTranscriptRows,
  sameTranscriptEvents,
  chatMessageIdForEvent,
  userTurnIndexFromTops,
  userTurnLabelFrom,
  userTurnsFromRows,
  type ChatMessage,
  type ToolTranscriptItem,
} from "./chatModel";
import type { DashboardAgentKind, DashboardDisplayState } from "./dashboardModel";
import { dashboardStrings } from "./dashboardStrings";
import { stateLabels } from "./stateLabels";
import { LocalImages } from "./AttachmentImages";
import { useComposerStore } from "../../stores/composerStore";
import { AGENT_DISPLAY_NAMES } from "../../lib/agentDisplayKind";
import { seatClock } from "../../lib/seatPresentation";
import "./Conversation.css";

const MAX_EXPANDED_TOOL_GROUPS = 256;

function clockLabel(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

const ChatBubble = memo(function ChatBubble({ context, highlighted, compact, agentKind, registerEventElement, images, ...message }: ChatMessage & {
  /** Files sent with this message, when its record carries no image. */
  images?: readonly File[];
  context: DashboardLinkContext | null;
  highlighted: boolean;
  compact: boolean;
  agentKind: DashboardAgentKind;
  registerEventElement: (eventId: string, element: HTMLDivElement | null) => void;
}) {
  const elementRef = useCallback((element: HTMLDivElement | null) => {
    registerEventElement(message.id, element);
  }, [message.id, registerEventElement]);
  const plainText = message.role === "user" && (agentKind === "claude" || agentKind === "claude-codex")
    ? visibleUserText({ text: message.text, bodyRef: null }) : message.text;
  const className = `cmux-dashboard-msg ${message.role === "assistant" ? "is-agent" : message.role === "error" ? "is-error" : "is-user"}${highlighted ? " is-source-highlighted" : ""}`;
  const sent = images ? <LocalImages files={images} /> : null;
  if (compact && message.role === "user") return <div className="cmux-own">
    <time className="cmux-own-time" dateTime={new Date(message.at).toISOString()}>{seatClock(message.at, Date.now())}</time>
    <div ref={elementRef} id={`dashboard-event-${message.id}`} data-dashboard-event={message.id} className={className} role="group" aria-label={dashboardStrings.chatRoleUser}>
      <div className="cmux-dashboard-msg-plain"><DashboardLinkedText text={plainText} context={context} /></div>{sent}
    </div>
  </div>;
  if (compact && message.role === "assistant") return <div ref={elementRef} id={`dashboard-event-${message.id}`} data-dashboard-event={message.id} className={className} role="group" aria-label={dashboardStrings.chatRoleAgent} title={clockLabel(message.at)}><MarkdownView text={message.text} context={context} /></div>;
  if (message.role === "assistant") return <div ref={elementRef} id={`dashboard-event-${message.id}`} data-dashboard-event={message.id} className={className}><MessageLabel message={message} /><MarkdownView text={message.text} context={context} /></div>;
  if (message.role === "error") return <div ref={elementRef} id={`dashboard-event-${message.id}`} data-dashboard-event={message.id} className={className}>{compact ? null : <MessageLabel message={message} />}<div className="cmux-dashboard-msg-plain"><DashboardLinkedText text={message.text} context={context} /></div></div>;
  return <div ref={elementRef} id={`dashboard-event-${message.id}`} data-dashboard-event={message.id} className={className}><MessageLabel message={message} /><div className="cmux-dashboard-msg-plain"><DashboardLinkedText text={plainText} context={context} /></div>{sent}</div>;
});

function MessageLabel({ message }: { message: ChatMessage }) {
  const label = message.role === "user" ? dashboardStrings.chatRoleUser : dashboardStrings.chatRoleAgent;
  return <div className="cmux-dashboard-msg-who"><span>{label}</span><span>{clockLabel(message.at)}</span></div>;
}

function keepComposerFocus(event: ReactMouseEvent): void {
  event.preventDefault();
}

type UserTurnNavState = { index: number; total: number; label: string; followingBottom: boolean };

function UserTurnNavBar({
  compact = false,
  index,
  total,
  label,
  followingBottom,
  onFirst,
  onPrev,
  onNext,
}: {
  compact?: boolean;
  index: number;
  total: number;
  label: string;
  followingBottom: boolean;
  onFirst?: () => void;
  onPrev: () => void;
  onNext: () => void;
}) {
  return <div
    className="cmux-dashboard-user-turn-nav"
    data-dashboard-user-turn-nav=""
    aria-label={total ? dashboardStrings.userTurnNavAriaLabel(index + 1, total) : "会話の移動"}
  >
    <span className="cmux-dashboard-user-turn-nav-buttons">
      {onFirst ? <button type="button" aria-label="最初へ" title="最初へ" onMouseDown={keepComposerFocus} onClick={onFirst}>
        <ArrowUpToLine aria-hidden="true" />
      </button> : null}
      <button
        type="button"
        aria-label={dashboardStrings.userTurnPrevAriaLabel}
        title={dashboardStrings.userTurnPrevAriaLabel}
        disabled={index <= 0}
        onMouseDown={keepComposerFocus}
        onClick={onPrev}
      >{compact ? <ChevronUp aria-hidden="true" /> : "▲"}</button>
      <button
        type="button"
        aria-label={onFirst ? "次の指示へ" : dashboardStrings.userTurnNextAriaLabel}
        title={onFirst ? "次の指示へ" : dashboardStrings.userTurnNextAriaLabel}
        disabled={!total || followingBottom}
        onMouseDown={keepComposerFocus}
        onClick={onNext}
      >{compact ? <ChevronDown aria-hidden="true" /> : "▼"}</button>
    </span>
    {!compact ? <><span className="cmux-dashboard-user-turn-nav-count" data-dashboard-user-turn-count={`${index + 1}/${total}`}>{`${index + 1}/${total}`}</span>
    <span className="cmux-dashboard-user-turn-nav-label">{label}</span></> : null}
  </div>;
}

function toolStatus(item: ToolTranscriptItem): string {
  return item.ok === false ? "✗" : item.ok ? "✓" : "…";
}

function previewText(text: string): { preview: string; hasMore: boolean } {
  const lines = text.split("\n");
  return { preview: lines.slice(0, 3).join("\n"), hasMore: lines.length > 3 };
}

const ToolDetails = memo(function ToolDetails({ context, ...tool }: ToolTranscriptItem & { context: DashboardLinkContext | null }) {
  const summary = useMemo(() => tool.summary ? tidyToolOutput(tool.summary) : null, [tool.summary]);
  const output = summary ? previewText(summary.text) : null;
  return <div className="cmux-dashboard-toolfold-item">
    <div>{`${toolStatus(tool)} ${tool.tool}`}{tool.target ? <> (<DashboardLinkedText text={tool.target} context={context} />)</> : null}</div>
    {summary?.lossy ? <ToolOutputNote /> : null}
    {output ? <div className="cmux-dashboard-tool-output"><DashboardLinkedText text={output.preview} context={context} /></div> : null}
    {output?.hasMore ? <details className="cmux-dashboard-tool-fulltext">
      <summary>▸ 全文</summary>
      <div><DashboardLinkedText text={summary?.text ?? ""} context={context} /></div>
    </details> : null}
  </div>;
});

function agentLabel(kind: DashboardAgentKind): string {
  return kind === "none" ? "セッション" : AGENT_DISPLAY_NAMES[kind];
}

/** 停止側の経過表示。分未満は丸め、時間単位まで粗くする (秒は刻まない)。 */
function coarseElapsedLabel(elapsedMs: number): string {
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return "最終出力 1分未満前";
  if (minutes < 60) return `最終出力 ${minutes}分前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `最終出力 ${hours}時間前`;
  return `最終出力 ${Math.floor(hours / 24)}日前`;
}

function ChatActivityFooter({ displayState, agentKind, lastOutputAt }: {
  displayState: DashboardDisplayState;
  agentKind: DashboardAgentKind;
  lastOutputAt: number | null;
}) {
  const [now, setNow] = useState(() => Date.now());
  const labels = stateLabels(displayState, agentKind !== "none");
  const working = labels.activity === "working";

  // 秒を刻むのは動いている間だけ。止まっている相手の経過秒を毎秒書き換えても
  // 「変わらない数字が動く」だけで、目を引くわりに何も伝えない。
  useEffect(() => {
    if (!working) return;
    let disposed = false;
    let timeoutId: number | undefined;
    const schedule = () => {
      timeoutId = window.setTimeout(() => {
        if (disposed) return;
        setNow(Date.now());
        schedule();
      }, 1_000);
    };
    schedule();
    return () => {
      disposed = true;
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
    };
  }, [working]);

  const elapsedMs = activityAgeMs(lastOutputAt, now);
  const timeLabel = elapsedMs === null
    ? "出力待ち"
    : working
      ? `最終出力 ${Math.floor(elapsedMs / 1_000)}秒前`
      : coarseElapsedLabel(elapsedMs);
  return <div className={`cmux-dashboard-chat-activity${working ? " is-working" : ""}`} title={labels.activityLabel} aria-live="polite">
    <DashboardStatusLabel label={labels.activityLabel} />
    <span>{`${agentLabel(agentKind)} · ${timeLabel}`}</span>
  </div>;
}

export function ChatTranscript(props: { trial: TrialTranscriptProps } | (Parameters<typeof LegacyChatTranscript>[0] & {
  archiveEnabled?: boolean;
  preparationDeadline?: number | null;
  archiveVisible?: boolean;
  archiveDescriptor?: TranscriptDescriptor | null;
  archiveReader?: TranscriptHistoryReader;
  archiveRetainedState?: ArchiveTranscriptProps["retainedState"];
  onArchiveUserMessages?: (messages:readonly {text:string;occurredAt:number}[]) => void;
  transcriptSearch?: ArchiveTranscriptProps["transcriptSearch"];
  onSearchNavigation?: ArchiveTranscriptProps["onSearchNavigation"];
})) {
  if ("trial" in props) return <TrialTranscript {...props.trial} />;
  const transcript = props.archiveEnabled || props.archiveReader || props.archiveDescriptor ? <ArchiveTranscript
    preparationDeadline={props.preparationDeadline}
    beforeFirstInstruction={props.beforeFirstInstruction}
    descriptor={props.archiveDescriptor ?? null} prepared={props.archiveReader} visible={props.archiveVisible} retainedState={props.archiveRetainedState}
    tabId={props.tabId} context={props.linkContext} targetEventId={props.targetEventId} targetEventRequest={props.targetEventRequest} onUserMessages={props.onArchiveUserMessages}
    transcriptSearch={props.transcriptSearch}
    onSearchNavigation={props.onSearchNavigation}
    compact={props.compact}
    tail={props.tail}
  /> : <LegacyChatTranscript {...props}/>;
  return <DashboardUiScope dashboard={Boolean(props.compact)}>{transcript}</DashboardUiScope>;
}

function LegacyChatTranscript({
  events: incomingEvents,
  compact = false,
  tail,
  sessionId = null,
  tabId = null,
  displayState = "idle",
  agentKind = "none",
  lastOutputAt = null,
  linkContext = null,
  targetEventId = null,
  targetEventRequest = 0,
  syntheticSource = null,
  telemetryHealth,
  recordUnsupported = false,
  beforeFirstInstruction,
  detailLoaded = false,
}: {
  events: readonly SemanticEventEnvelope[];
  beforeFirstInstruction?: boolean;
  compact?: boolean;
  /** Follows the last message: messages on their way, and what the AI is doing. */
  tail?: ReactNode;
  sessionId?: string | null;
  tabId?: string | null;
  displayState?: DashboardDisplayState;
  agentKind?: DashboardAgentKind;
  lastOutputAt?: number | null;
  linkContext?: DashboardLinkContext | null;
  targetEventId?: string | null;
  targetEventRequest?: number;
  syntheticSource?: { eventId: string; text: string; at: number } | null;
  /** livebrief の telemetry_health ("live" / "ended" / "unlinked" / "unavailable")。 */
  telemetryHealth?: string;
  /** The tab runs a CLI whose conversation record mycmux cannot read. */
  recordUnsupported?: boolean;
  /** True only after the detail (max 200) event slice has been fetched. */
  detailLoaded?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const eventElements = useRef(new Map<string, HTMLDivElement>());
  const syntheticSourceElement = useRef<HTMLDivElement>(null);
  const syntheticSourceId = syntheticSource?.eventId;
  const registerEventElement = useCallback((eventId: string, element: HTMLDivElement | null) => {
    if (element) eventElements.current.set(eventId, element);
    else eventElements.current.delete(eventId);
  }, []);
  const findEventElement = useCallback((eventId: string) => {
    const synthetic = syntheticSourceElement.current;
    return synthetic?.dataset.dashboardEvent === eventId ? synthetic : eventElements.current.get(eventId);
  }, []);

  // Live event polling can return a fresh copy of the same slice.
  const [previousEvents, setPreviousEvents] = useState(incomingEvents);
  const events = useMemo(() => (
    sameTranscriptEvents(previousEvents, incomingEvents) ? previousEvents : incomingEvents
  ), [previousEvents, incomingEvents]);
  if (events !== previousEvents) setPreviousEvents(events);
  const targetMessageId = useMemo(() => (
    targetEventId ? chatMessageIdForEvent(events, targetEventId) : null
  ), [events, targetEventId]);
  const lastSourceRequestRef = useRef<string | null>(null);
  const followRef = useRef(true);
  const navRafRef = useRef<number | null>(null);
  const lastNavRef = useRef<UserTurnNavState | null>(null);
  const [{ expandedToolGroups, evictedToolGroups, evictions }, setToolDisclosures] = useState(() => ({
    expandedToolGroups: new Set<string>(), evictedToolGroups: new Set<string>(), evictions: 0,
  }));
  const reportedEvictions = useRef(0);
  useLayoutEffect(() => {
    if (evictions === reportedEvictions.current) return;
    reportToolDisclosureEvictions(evictions - reportedEvictions.current);
    reportedEvictions.current = evictions;
    // The refs have closed the evicted elements during this commit.
    setToolDisclosures(current => current.evictedToolGroups === evictedToolGroups
      ? { ...current, evictedToolGroups: new Set<string>() }
      : current);
  }, [evictions, evictedToolGroups]);
  const rows = useMemo(() => toChatTranscriptRows(events, agentKind, !compact), [events, agentKind, compact]);
  const userTurns = useMemo(() => userTurnsFromRows(rows), [rows]);
  const [userTurnNav, setUserTurnNav] = useState<UserTurnNavState | null>(() => {
    if (!userTurns.length) return null;
    const index = userTurns.length - 1;
    const next = {
      index,
      total: userTurns.length,
      label: userTurnLabelFrom(userTurns[index]?.text ?? ""),
      followingBottom: true,
    };
    lastNavRef.current = next;
    return next;
  });

  const refreshUserTurnNav = useCallback(() => {
    if (navRafRef.current != null) return;
    navRafRef.current = requestAnimationFrame(() => {
      navRafRef.current = null;
      if (!userTurns.length) {
        if (lastNavRef.current !== null) {
          lastNavRef.current = null;
          setUserTurnNav(null);
        }
        return;
      }
      const node = scrollRef.current;
      const followingBottom = !node || followRef.current;
      const containerTop = followingBottom ? 0 : node.getBoundingClientRect().top;
      const index = userTurnIndexFromTops(userTurns.length, containerTop, followingBottom, (turnIndex) => (
        findEventElement(userTurns[turnIndex].id)?.getBoundingClientRect().top ?? Number.POSITIVE_INFINITY
      ));
      const next = {
        index,
        total: userTurns.length,
        label: userTurnLabelFrom(userTurns[index].text),
        followingBottom,
      };
      const prev = lastNavRef.current;
      if (
        prev
        && prev.index === next.index
        && prev.total === next.total
        && prev.label === next.label
        && prev.followingBottom === next.followingBottom
      ) return;
      lastNavRef.current = next;
      setUserTurnNav(next);
    });
  }, [findEventElement, userTurns]);

  const [pausedAt, setPausedAt] = useState<string | null>(null);
  // Grok's reply is one record that grows under the same ID, so its length tells what arrived.
  const lastEvent = useMemo(() => {
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index];
      if (row.kind === "message" && row.message.role !== "question") return `${row.message.id}:${row.message.text.length}`;
    }
    return "";
  }, [rows]);
  const setFollowing = useCallback((following: boolean) => {
    if (followRef.current === following) return;
    followRef.current = following;
    if (compact) setPausedAt(following ? null : lastEvent);
    refreshUserTurnNav();
  }, [refreshUserTurnNav, compact, lastEvent]);
  const { atBottom, measureBottom } = useConversationBottom();
  const { rememberPosition: rememberScroll, readScroll, inputProps } = useTranscriptScrollIntent(setFollowing);
  const rememberPosition = useCallback((node: HTMLElement) => {
    rememberScroll(node);
    if (compact) measureBottom(node);
  }, [compact, measureBottom, rememberScroll]);

  const scrollToBottom = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    setFollowing(true);
    node.scrollTop = node.scrollHeight;
    rememberPosition(node);
    refreshUserTurnNav();
  }, [setFollowing, rememberPosition, refreshUserTurnNav]);
  useDashboardSend(compact ? sessionId : null, scrollToBottom);
  const scrollToFirst = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    setFollowing(false);
    node.scrollTop = 0;
    rememberPosition(node);
    refreshUserTurnNav();
  }, [setFollowing, rememberPosition, refreshUserTurnNav]);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) { refreshUserTurnNav(); return; }
    const align = () => {
      if (followRef.current && node.clientHeight && !atTranscriptBottom(node)) node.scrollTop = node.scrollHeight;
      rememberPosition(node);
      refreshUserTurnNav();
    };
    align();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(align);
    observer.observe(node);
    // The scrollport can stay the same size while Markdown or a disclosure grows.
    for (const row of node.children) observer.observe(row, { box: "border-box" });
    return () => observer.disconnect();
  }, [rows, syntheticSourceId, compact, refreshUserTurnNav, rememberPosition]);

  // Cancel a pending measurement when its turn list is replaced.
  useLayoutEffect(() => () => {
    if (navRafRef.current != null) cancelAnimationFrame(navRafRef.current);
    navRafRef.current = null;
  }, [refreshUserTurnNav]);

  useLayoutEffect(() => {
    if (!targetEventId || !targetMessageId) {
      lastSourceRequestRef.current = null;
      return;
    }
    const requestKey = JSON.stringify([sessionId, targetEventId, targetEventRequest]);
    if (lastSourceRequestRef.current === requestKey) return;
    const node = findEventElement(targetMessageId);
    if (!node) return; // The deeper event slice may still be on its way.
    lastSourceRequestRef.current = requestKey;
    setFollowing(false);
    node.scrollIntoView({ block: "nearest" });
    if (scrollRef.current) rememberPosition(scrollRef.current);
    refreshUserTurnNav();
  }, [findEventElement, setFollowing, rememberPosition, refreshUserTurnNav, sessionId, targetEventId, targetMessageId, targetEventRequest, rows, syntheticSourceId]);

  const onToolGroupToggle = useCallback((key: string, open: boolean) => {
    setToolDisclosures(current => {
      if (current.expandedToolGroups.has(key) === open) return current;
      const next = new Set(current.expandedToolGroups);
      if (open) next.add(key);
      else next.delete(key);
      if (next.size <= MAX_EXPANDED_TOOL_GROUPS) return { ...current, expandedToolGroups: next };
      const oldest = next.values().next().value!;
      next.delete(oldest);
      return {
        expandedToolGroups: next,
        evictedToolGroups: new Set(current.evictedToolGroups).add(oldest),
        evictions: current.evictions + 1,
      };
    });
  }, []);

  const scrollToUserTurn = useCallback((target: ChatMessage) => {
    setFollowing(false);
    findEventElement(target.id)?.scrollIntoView({ block: "start" });
    if (scrollRef.current) rememberPosition(scrollRef.current);
    refreshUserTurnNav();
  }, [findEventElement, setFollowing, rememberPosition, refreshUserTurnNav]);

  const jumpUserTurn = useCallback((direction: -1 | 1) => {
    const currentIndex = lastNavRef.current?.index ?? userTurnNav?.index ?? 0;
    if (direction === 1 && currentIndex >= userTurns.length - 1) {
      scrollToBottom();
      return;
    }
    const nextIndex = currentIndex + direction;
    const target = userTurns[nextIndex];
    if (!target) return;
    scrollToUserTurn(target);
  }, [scrollToBottom, scrollToUserTurn, userTurnNav?.index, userTurns]);

  const userTurnRequest = useDashboardViewStore((state) => (
    tabId ? state.userTurnRequests[tabId] ?? null : null
  ));
  useEffect(() => {
    if (!tabId || !userTurnRequest || !detailLoaded) return;
    // Resolve the target before claiming: if the list we have cannot satisfy the
    // request (the shallow 12-event slice, or detail still on its way), leave it
    // queued and let the next list change retry instead of consuming it for nothing.
    const request = userTurnRequest;
    if (request.kind === "first" || request.kind === "images") {
      if (useDashboardViewStore.getState().claimUserTurnRequest(tabId, request.seq) && request.kind === "first") scrollToFirst();
      return;
    }
    let target: (typeof userTurns)[number] | undefined;
    if (request.kind === "step") {
      // The nav index only means something against the list it was computed on;
      // after a shallow->detail swap, step from the latest turn instead.
      const nav = lastNavRef.current;
      const currentIndex = nav && nav.total === userTurns.length ? nav.index : userTurns.length - 1;
      target = userTurns[currentIndex + request.delta];
    } else if (request.kind === "label") {
      for (let index = userTurns.length - 1; index >= 0; index -= 1) {
        const candidate = userTurns[index];
        if (candidate && labelsMatch(request.label, candidate.text)) {
          target = candidate;
          break;
        }
      }
    } else {
      target = userTurns[userTurns.length - 1];
    }
    // A step past either end is a legitimate no-op and is consumed; a label that
    // is not in the list yet may still arrive with the detail, so it stays queued.
    if (!target && request.kind !== "step") return;
    const claimed = useDashboardViewStore.getState().claimUserTurnRequest(tabId, request.seq);
    if (!claimed || !target) return;
    scrollToUserTurn(target);
  }, [detailLoaded, scrollToUserTurn, scrollToFirst, tabId, userTurnRequest, userTurns]);

  const sentImages = useComposerStore((state) => state.dashboardEchoImages);
  const rowElements = useMemo(() => rows.map((row) => {
    if (row.kind === "message") {
      if (row.message.role === "question") return null;
      return <ChatBubble
        key={row.message.id}
        {...row.message}
        images={row.message.role === "user" ? sentImages[`${sessionId}:${row.message.id}`] : undefined}
        compact={compact}
        agentKind={agentKind}
        context={linkContext}
        registerEventElement={registerEventElement}
        highlighted={row.message.id === targetMessageId}
      />;
    }
    const disclosureKey = `${sessionId ?? "none"}:${row.id}`;
    const open = expandedToolGroups.has(disclosureKey);
    const tools = row.tools.map((tool) => <ToolDetails key={tool.id} {...tool} context={linkContext} />);
    return <details
      key={row.id}
      className="cmux-dashboard-toolfold"
      open={open}
      ref={element => {
        // A native toggle can open and be evicted before React commits open=true.
        if (element?.open && !open && evictedToolGroups.has(disclosureKey)) element.open = false;
      }}
      onToggle={(event) => onToolGroupToggle(disclosureKey, event.currentTarget.open)}
    >
      <summary>{`▸ ツール実行 ${row.tools.length}件`}</summary>
      {tools}
    </details>;
  }), [rows, compact, agentKind, linkContext, targetMessageId, registerEventElement, sessionId, expandedToolGroups, evictedToolGroups, onToolGroupToggle, events, sentImages]);
  const footer = compact ? null : <ChatActivityFooter displayState={displayState} agentKind={agentKind} lastOutputAt={lastOutputAt} />;
  // The shallow list slice is always cut; only the full one says what is out of reach.
  const olderNotice = detailLoaded && events[0]?.olderOmitted
    ? <div className="cmux-chat-older-notice">これより前は端末で確認してください</div> : null;
  const extra = tail ? <div className="cmux-conversation-tail">{tail}</div> : null;
  const columnMode = useContext(DashboardColumnContext);
  // An empty transcript needs no explanation. Keep read errors.
  if (!rows.length && !syntheticSource) {
    if (columnMode === "shell" && sessionId) {
      return <><DashboardTerminalTab key={sessionId} sessionId={sessionId} />{extra}</>;
    }
    if (compact && events.some(event => event.kind.type === "toolStart" || event.kind.type === "toolEnd")) {
      return <>{olderNotice}<div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty="work" role="status">{dashboardStrings.noReplyYet}</div>{extra}</>;
    }
    if (compact && !olderNotice && events.length && stateLabels(displayState).activity === "working") {
      return <><div className="cmux-dashboard-chat-empty" />{extra}</>;
    }
    if (compact && beforeFirstInstruction && !events.length) {
      return <><div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty="empty" />{extra}</>;
    }
    const unreadable = recordUnsupported || telemetryHealth === "unlinked" || telemetryHealth === "unavailable";
    return <><div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty={unreadable ? "unavailable" : "empty"}>
      {recordUnsupported ? <div>{dashboardStrings.recordUnsupported}</div> : unreadable
        ? <>
          <div>{dashboardStrings.chatUnavailable}</div>
          <div className="cmux-dashboard-chat-empty-reason">
            {telemetryHealth === "unavailable" ? dashboardStrings.telemetryUnavailable : dashboardStrings.telemetryUnlinked}
          </div>
        </>
        : olderNotice}
    </div>{footer}{extra}</>;
  }
  const navigation = compact || (userTurnNav && userTurns.length) ? <UserTurnNavBar
      compact={compact}
      index={userTurnNav?.index ?? 0}
      total={userTurns.length}
      label={userTurnNav?.label ?? ""}
      followingBottom={userTurnNav?.followingBottom ?? true}
      onFirst={compact ? scrollToFirst : undefined}
      onPrev={() => jumpUserTurn(-1)}
      onNext={() => jumpUserTurn(1)}
    /> : null;
  return <div className="cmux-dashboard-chat-transcript">
    {compact ? <ConversationActions>{navigation}</ConversationActions> : navigation}
    <div ref={scrollRef} tabIndex={0} {...inputProps} onScroll={event => {
      readScroll(event.currentTarget);
      if (compact) measureBottom(event.currentTarget);
      refreshUserTurnNav();
    }} role="log" aria-label={dashboardStrings.chatAriaLabel} className="cmux-dashboard-chat">
    {olderNotice}
    {syntheticSource ? <div ref={syntheticSourceElement} id={`dashboard-event-${syntheticSource.eventId}`} data-dashboard-event={syntheticSource.eventId} className={`cmux-dashboard-msg is-agent is-status-source${syntheticSource.eventId === targetEventId ? " is-source-highlighted" : ""}`}>
      <div className="cmux-dashboard-msg-who"><span>状態イベント</span><span>{clockLabel(syntheticSource.at)}</span></div>
      <div className="cmux-dashboard-msg-plain">{syntheticSource.text}</div>
    </div> : null}
    {rowElements}
    {footer}
    {extra}
  </div>
  {compact && <ConversationJumps away={pausedAt !== null && !atBottom} unread={lastEvent !== pausedAt} onLatest={scrollToBottom}
    onPrevious={userTurnNav && userTurnNav.index > 0 ? () => jumpUserTurn(-1) : undefined}
    onNext={userTurns.length && !userTurnNav?.followingBottom ? () => jumpUserTurn(1) : undefined} />}
  </div>;
}
