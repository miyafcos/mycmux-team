import { ConversationActions, LatestRow } from "./DashboardChatNavigation";
import { TrialTranscript, type TrialTranscriptProps } from "./TrialTranscript";
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type Ref } from "react";
import { createPortal } from "react-dom";
import { ArrowUpToLine, ChevronDown, ChevronUp } from "lucide-react";
import { DashboardStatusLabel, DashboardUiScope } from "./DashboardUi";
import type { SemanticEventEnvelope, TranscriptDescriptor } from "../../lib/livebrief";
import type { TranscriptHistoryReader } from "../../stores/transcriptHistoryStore";
import { ArchiveTranscript, type ArchiveTranscriptProps } from "./ArchiveTranscript";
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

const MAX_EXPANDED_TOOL_GROUPS = 256;

function clockLabel(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

const ChatBubble = memo(function ChatBubble({ context, highlighted, compact, registerEventElement, ...message }: ChatMessage & {
  context: DashboardLinkContext | null;
  highlighted: boolean;
  compact: boolean;
  registerEventElement: (eventId: string, element: HTMLDivElement | null) => void;
}) {
  const elementRef = useCallback((element: HTMLDivElement | null) => {
    registerEventElement(message.id, element);
  }, [message.id, registerEventElement]);
  const className = `cmux-dashboard-msg ${message.role === "assistant" ? "is-agent" : message.role === "error" ? "is-error" : "is-user"}${highlighted ? " is-source-highlighted" : ""}`;
  if (compact && (message.role === "assistant" || message.role === "user")) return <div ref={elementRef} id={`dashboard-event-${message.id}`} data-dashboard-event={message.id} className={className} role="group" aria-label={message.role === "user" ? dashboardStrings.chatRoleUser : dashboardStrings.chatRoleAgent} title={clockLabel(message.at)}>{message.role === "assistant" ? <MarkdownView text={message.text} context={context} /> : <div className="cmux-dashboard-msg-plain"><DashboardLinkedText text={message.text} context={context} /></div>}</div>;
  if (message.role === "assistant") return <div ref={elementRef} id={`dashboard-event-${message.id}`} data-dashboard-event={message.id} className={className}><MessageLabel message={message} /><MarkdownView text={message.text} context={context} /></div>;
  if (message.role === "error") return <div ref={elementRef} id={`dashboard-event-${message.id}`} data-dashboard-event={message.id} className={className}><MessageLabel message={message} /><div className="cmux-dashboard-msg-plain"><DashboardLinkedText text={message.text} context={context} /></div></div>;
  return <div ref={elementRef} id={`dashboard-event-${message.id}`} data-dashboard-event={message.id} className={className}><MessageLabel message={message} /><div className="cmux-dashboard-msg-plain"><DashboardLinkedText text={message.text} context={context} /></div></div>;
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
  if (kind === "claude") return "Claude Code";
  if (kind === "codex") return "Codex";
  if (kind === "claude-codex") return "Claude Code / Codex";
  if (kind === "grok") return "Grok Build";
  return "セッション";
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

  const elapsedMs = lastOutputAt ? Math.max(0, now - lastOutputAt) : null;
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
    navigationTarget={props.navigationTarget}
  /> : <LegacyChatTranscript {...props}/>;
  const working = props.compact && !props.navigationTarget && props.telemetryHealth !== "ended"
    && stateLabels(props.displayState ?? "idle").activity === "working";
  return <DashboardUiScope dashboard={Boolean(props.compact)}>
    {transcript}
    {working ? <div className="cmux-dashboard-thinking" role="status">
      <span aria-hidden="true" />考え中…
    </div> : null}
  </DashboardUiScope>;
}

function LegacyChatTranscript({
  events: incomingEvents,
  onFollowingChange,
  scrollToBottomRef,
  compact = false,
  sessionId = null,
  navigationTarget = null,
  tabId = null,
  displayState = "idle",
  agentKind = "none",
  lastOutputAt = null,
  linkContext = null,
  targetEventId = null,
  targetEventRequest = 0,
  syntheticSource = null,
  telemetryHealth,
  beforeFirstInstruction,
  emptyHint,
  detailLoaded = false,
}: {
  events: readonly SemanticEventEnvelope[];
  beforeFirstInstruction?: boolean;
  emptyHint?: string;
  onFollowingChange?: (following: boolean) => void;
  scrollToBottomRef?: Ref<() => void>;
  compact?: boolean;
  sessionId?: string | null;
  navigationTarget?: HTMLElement | null;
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
  /** True only after the detail (max 200) event slice has been fetched. */
  detailLoaded?: boolean;
}) {
  const dashboard = compact && !navigationTarget;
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
  const rows = useMemo(() => toChatTranscriptRows(events, agentKind, !dashboard), [events, agentKind, dashboard]);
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
  const lastEvent = events[events.length - 1]?.eventId ?? "";
  const setFollowing = useCallback((following: boolean) => {
    if (followRef.current === following) return;
    followRef.current = following;
    if (dashboard) setPausedAt(following ? null : lastEvent);
    onFollowingChange?.(following);
    refreshUserTurnNav();
  }, [onFollowingChange, refreshUserTurnNav, dashboard, lastEvent]);
  const { rememberPosition, readScroll, inputProps } = useTranscriptScrollIntent(setFollowing);
  useLayoutEffect(() => { onFollowingChange?.(followRef.current); }, [onFollowingChange]);

  const scrollToBottom = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    setFollowing(true);
    node.scrollTop = node.scrollHeight;
    rememberPosition(node);
    refreshUserTurnNav();
  }, [setFollowing, rememberPosition, refreshUserTurnNav]);
  useImperativeHandle(scrollToBottomRef, () => scrollToBottom, [scrollToBottom]);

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
  }, [detailLoaded, scrollToUserTurn, tabId, userTurnRequest, userTurns]);

  const rowElements = useMemo(() => rows.map((row) => {
    if (row.kind === "message") {
      if (row.message.role === "question") return null;
      return <ChatBubble
        key={row.message.id}
        {...row.message}
        compact={compact}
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
      <summary>{compact ? <><span className="cmux-dashboard-tool-marker">▸ </span><span className="cmux-dashboard-tool-name">{`ツール実行 ${row.tools.length}件`}</span><span className="cmux-dashboard-tool-target">{row.tools[0]?.target}</span><span className="cmux-dashboard-tool-time">{clockLabel(events.find((event) => event.eventId === row.id)?.occurredAt ?? 0)}</span></> : `▸ ツール実行 ${row.tools.length}件`}</summary>
      {compact ? <div className="cmux-dashboard-tool-content">{tools}</div> : tools}
    </details>;
  }), [rows, compact, linkContext, targetMessageId, registerEventElement, sessionId, expandedToolGroups, evictedToolGroups, onToolGroupToggle, events]);
  const footer = compact ? null : <ChatActivityFooter displayState={displayState} agentKind={agentKind} lastOutputAt={lastOutputAt} />;
  // 0行の理由は2種類ある。読めていないだけなのに「記録がありません」と言うと
  // 会話が消えたように読めるので、取得できていない側は別文言+理由を出す。
  if (!rows.length && !syntheticSource) {
    if (dashboard && events.length && stateLabels(displayState).activity === "working") {
      return <div className="cmux-dashboard-chat-empty" />;
    }
    if (dashboard && beforeFirstInstruction && !events.length) {
      return <div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty="empty" role="status">{dashboardStrings.chatBeforeFirstInstruction}</div>;
    }
    const unreadable = telemetryHealth === "unlinked" || telemetryHealth === "unavailable";
    return <><div className="cmux-dashboard-chat-empty" data-dashboard-chat-empty={unreadable ? "unavailable" : "empty"}>
      {unreadable
        ? <>
          <div>{dashboardStrings.chatUnavailable}</div>
          <div className="cmux-dashboard-chat-empty-reason">
            {telemetryHealth === "unavailable" ? dashboardStrings.telemetryUnavailable : dashboardStrings.telemetryUnlinked}
          </div>
        </>
        : emptyHint ?? dashboardStrings.chatEmpty}
    </div>{footer}</>;
  }
  const scrollToFirst = () => {
    const node = scrollRef.current;
    if (!node) return;
    setFollowing(false);
    node.scrollTop = 0;
    rememberPosition(node);
    refreshUserTurnNav();
  };
  const navigation = dashboard || (userTurnNav && userTurns.length) ? <UserTurnNavBar
      compact={compact}
      index={userTurnNav?.index ?? 0}
      total={userTurns.length}
      label={userTurnNav?.label ?? ""}
      followingBottom={userTurnNav?.followingBottom ?? true}
      onFirst={dashboard ? scrollToFirst : undefined}
      onPrev={() => jumpUserTurn(-1)}
      onNext={() => jumpUserTurn(1)}
    /> : null;
  return <div className="cmux-dashboard-chat-transcript">
    {dashboard ? <ConversationActions>{navigation}</ConversationActions> : compact && navigationTarget ? createPortal(navigation, navigationTarget) : navigation}
    <div ref={scrollRef} tabIndex={0} {...inputProps} onScroll={event => {
      readScroll(event.currentTarget);
      refreshUserTurnNav();
    }} role="log" aria-label={dashboardStrings.chatAriaLabel} className="cmux-dashboard-chat">
    {syntheticSource ? <div ref={syntheticSourceElement} id={`dashboard-event-${syntheticSource.eventId}`} data-dashboard-event={syntheticSource.eventId} className={`cmux-dashboard-msg is-agent is-status-source${syntheticSource.eventId === targetEventId ? " is-source-highlighted" : ""}`}>
      <div className="cmux-dashboard-msg-who"><span>状態イベント</span><span>{clockLabel(syntheticSource.at)}</span></div>
      <div className="cmux-dashboard-msg-plain">{syntheticSource.text}</div>
    </div> : null}
    {rowElements}
    {footer}
  </div>
  {dashboard && <LatestRow away={pausedAt !== null} unread={lastEvent !== pausedAt} onLatest={scrollToBottom} />}
  </div>;
}
