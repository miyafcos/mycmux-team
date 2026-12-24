import { OptimisticContent } from "./AttachmentImages";
import { ColumnActions, ColumnNavigation } from "./DashboardChatNavigation";
import { windowLabel } from "../../lib/windowContext";
import { resolveAgentConversationKind } from "../../lib/agentConversationKind";
import { getAgentDormancyRecord, getWindowFragments, type PreviewArtifactInfo } from "../../lib/ipc";
import { PEER_WEB_TRANSCRIPT_UNAVAILABLE } from "../../stores/webPaneTranscriptStore";
import { dormantAgentDescription, resolveDormantResumeIdentity } from "../../lib/agentDormancy";
import type { LiveSessionBrief, SemanticEventEnvelope } from "../../lib/livebrief";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import LauncherPane from "../workspace/LauncherPane";
import ErrorBoundary from "../common/ErrorBoundary";
import { useDashboardViewStore } from "../../stores/dashboardViewStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { useToastStore } from "../../stores/toastStore";
import { confirm } from "../../lib/appConfirmation";
import { isPreparingLayoutQuit } from "../../lib/layoutQuit";
import { closePaneOperation, isPaneTabClosing } from "../../lib/paneCloseOperation";
import { sessionsWithUnsentDrafts } from "../../lib/paneCloseImpact";
import { isRestorableTab } from "../../lib/tabLifecycle";
import type { WebPaneTranscriptEntry } from "../../stores/webPaneTranscriptStore";
import { useSessionAttentionStore } from "../../stores/sessionAttentionStore";
import { canRetryDashboardMessage, dashboardRetryBusy, useComposerStore, type DashboardOptimisticMessage } from "../../stores/composerStore";
import { DashboardTelemetryFallback } from "./DashboardSessionDetail";
import { ChatTranscript } from "./ChatTranscript";
import { BackgroundWorkBadge } from "./BackgroundWorkBadge";
import { displayStateLabel, stallLabel } from "./DashboardCardRow";
import { activityAgeMinutes } from "../../lib/activityAge";
import { type DashboardCardModel, isAgentCard, resolveDisplayState, terminalAgentKind } from "./dashboardModel";
import { isRecordlessAgentKind } from "../../lib/agentDisplayKind";
import { dashboardStrings } from "./dashboardStrings";
import { dashboardActivity } from "./dashboardActivity";
import { instrumentLineFromTelemetry } from "./instrumentLine";
import { QuestionCard } from "./QuestionCard";
import { stateLabels } from "./stateLabels";
import { useArchiveDescriptor } from "./useTranscriptHistory";
import { conversationPreparationDeadline, useConversationPreparation } from "./conversationPreparation";
import { useSettingsStore } from "../../stores/settingsStore";
import { delegationReadWithTimeout } from "./delegationModel";
import { Check, ExternalLink, EyeOff, Globe, Info, LoaderCircle, PanelsTopLeft, Pin, PinOff, RotateCcw, SquareX } from "lucide-react";
import { DashboardGlyph, DashboardIconButton, DashboardStatusMark } from "./DashboardUi";

const EMPTY_OPTIMISTIC_MESSAGES: readonly DashboardOptimisticMessage[] = [];
const EMPTY_EVENTS: readonly SemanticEventEnvelope[] = [];

function currentLocalPane(card: DashboardCardModel) {
  if (card.windowLabel || isPreparingLayoutQuit() || isPaneTabClosing(card.tab.id)) return;
  const pane = useWorkspaceListStore.getState().getWorkspace(card.workspaceId)?.panes.find(item => item.id === card.paneId);
  return pane?.tabs.some(tab => tab.id === card.tab.id && tab.sessionId === card.tab.sessionId
    && tab.type === card.tab.type && tab.lifecycle === card.tab.lifecycle) ? pane : undefined;
}

function launchInColumn(card: DashboardCardModel, create: () => void, onReplaced?: (from: string, to: string) => void): boolean {
  const view = useDashboardViewStore.getState();
  const before = currentLocalPane(card);
  if (!before || !view.open || view.chatColumnTabIds[view.activeChatColumn] !== card.tab.id
    || card.tab.type !== "launcher" || !isRestorableTab(card.tab)) return false;
  create();
  const after = currentLocalPane(card);
  const created = after?.tabs.find(tab => tab.id === after.activeTabId && !before.tabs.some(old => old.id === tab.id));
  if (!created) return false;
  onReplaced?.(card.tab.id, created.id);
  view.replaceLauncherColumn(card.tab.id, created.id);
  const list = useWorkspaceListStore.getState();
  if (list.activeWorkspaceId !== card.workspaceId) list.setActiveWorkspace(card.workspaceId);
  return true;
}

function CloseDashboardTab({ card }: { card: DashboardCardModel }) {
  const [pending, setPending] = useState(false);
  const close = async () => {
    if (pending || !currentLocalPane(card)) return;
    setPending(true);
    try {
      const { workspaceId, paneId, tab } = card;
      const hasDraft = sessionsWithUnsentDrafts([tab.sessionId], useComposerStore.getState()).length > 0;
      const message = `「${card.workspace.name} › ${card.label}」のタブ自体を閉じますか？${hasDraft ? "\n未送信の下書きがあります。" : ""}`;
      if (!await confirm(message, { title: "タブを閉じる", okLabel: "タブを閉じる", kind: "warning" })) return;
      if (!currentLocalPane(card)) return;
      const result = await closePaneOperation({ kind: "tab", workspaceId, paneId, tabId: tab.id }, "ui", { draftsAccepted: hasDraft });
      if (result.status === "closed" && result.closedTabIds?.includes(tab.id)) {
        const view = useDashboardViewStore.getState();
        const index = view.chatColumnTabIds.indexOf(tab.id);
        if (index >= 0) view.removeChatColumn(index);
      }
      if (result.status === "refused") {
        useToastStore.getState().pushToast(result.reason === "last"
          ? "最後のタブです。先に別のタブを作成してください。" : "今はこのタブを閉じられません。", "info");
      }
    } catch {
      useToastStore.getState().pushToast("タブの終了を確認できませんでした。", "error");
    } finally { setPending(false); }
  };
  return <button type="button" data-dashboard-tab-close={card.tab.id} className="cmux-dashboard-chat-header-action cmux-dashboard-chat-header-btn"
    aria-label="タブを閉じる" title="タブを閉じる" disabled={pending}
    onClick={event => { event.stopPropagation(); void close(); }}><SquareX aria-hidden="true" /></button>;
}

function useReducedMotion(): boolean {
  const getPreference = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
  const [reducedMotion, setReducedMotion] = useState(getPreference);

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

export function ChatColumn({
  card,
  events,
  now,
  active,
  columnColor,
  pinned,
  dragging,
  dropPreview,
  motion,
  targetEventId,
  targetEventRequest,
  syntheticSource,
  onActivate,
  composer,
  onTogglePin,
  onClose,
  onFocusComposer,
  onJump,
  onLauncherReplaced,
  onReorderKeyDown,
  onPreviewArtifact,
  webTranscript = null,
  onRefreshWebTranscript,
  detailLoaded = false,
}: {
  card: DashboardCardModel;
  events: readonly SemanticEventEnvelope[];
  now: number;
  active: boolean;
  columnColor?: string;
  pinned: boolean;
  dragging: boolean;
  dropPreview: boolean;
  motion: "enter" | "resize" | "exit" | "expand" | null;
  targetEventId: string | null;
  targetEventRequest: number;
  syntheticSource: { eventId: string; text: string; at: number } | null;
  onActivate: () => void;
  composer?: React.ReactNode;
  onTogglePin: () => void;
  onClose: () => void;
  onFocusComposer: (brief: LiveSessionBrief | undefined) => void;
  onJump: () => void;
  onLauncherReplaced?: (from: string, to: string) => void;
  onReorderKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  onPreviewArtifact?: (info: PreviewArtifactInfo) => void;
  /** Set for a Web tab: what its pane was showing at the last read. */
  webTranscript?: WebPaneTranscriptEntry | null;
  onRefreshWebTranscript?: () => void;
  detailLoaded?: boolean;
}) {
  const sessionId = card.tab.sessionId;
  const { workspaceId, paneId } = card;
  const canPreviewInternally = card.tab.type === undefined || card.tab.type === "terminal";
  const linkContext = useMemo(() => ({
    workspaceId,
    paneId,
    sessionId,
    canPreviewInternally,
    openInDashboardPreview: onPreviewArtifact,
  }), [workspaceId, paneId, sessionId, canPreviewInternally, onPreviewArtifact]);
  const dormantDescription = card.neverStarted || card.telemetryHealth === "live" ? undefined : dormantAgentDescription(card.mark);
  const savedRecord = useSessionAttentionStore((state) => state.dormantCompletionsBySession[sessionId]?.receipt);
  const resumeIdentity = resolveDormantResumeIdentity(card.tab);
  const recordKey = dormantDescription && savedRecord && resumeIdentity?.agentKind === savedRecord.agentKind
    && resumeIdentity.resumeSessionId === savedRecord.agentSessionId ? `${sessionId}:${savedRecord.agentSessionId}:${savedRecord.savedAt}` : null;
  const [record, setRecord] = useState<{ key: string; events: readonly SemanticEventEnvelope[]; error?: string } | null>(null);
  useEffect(() => {
    if (!recordKey || !savedRecord) return;
    let cancelled = false;
    void getAgentDormancyRecord(savedRecord).then((result) => {
      if (!cancelled) setRecord({ key: recordKey, events: result.events });
    }).catch((error) => {
      if (!cancelled) setRecord({ key: recordKey, events: EMPTY_EVENTS, error: `保存した会話を開けませんでした: ${String(error)}` });
    });
    return () => { cancelled = true; };
  }, [recordKey, savedRecord, sessionId]);
  const recordLoaded = recordKey !== null && record?.key === recordKey;
  const historyMode = useSettingsStore((s) => s.conversationHistoryMode);
  const launcher = card.tab.type === "launcher" && isRestorableTab(card.tab) && !card.windowLabel;
  // Reattaching a PTY briefly clears the live badge. Keep the same reader
  // until the monitor observes the foreground process again. The mapping
  // still has to match this tab, PTY and kind before the reader can bind.
  const archiveKind = card.agentKind === "none" && card.volatileMetadata?.liveAgentObservationKnown === false
    ? resolveAgentConversationKind(card.volatileMetadata, card.metadata?.agentKind, card.tab.agentKind ?? card.brief?.agentKind)
    : card.agentKind;
  const archiveEligible = !launcher && historyMode !== "legacy" && !webTranscript && !recordKey && !card.neverStarted
    && (archiveKind === "claude" || archiveKind === "claude-codex" || archiveKind === "codex");
  const column = useRef<HTMLElement>(null);
  const tabFromBadge = useRef<EventTarget | null>(null);
  const [header, setHeader] = useState<HTMLDivElement | null>(null);
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const navigation = useMemo(() => ({ header, footer }), [header, footer]);
  const [inView, setInView] = useState(true);
  useEffect(() => {
    if (!column.current || !archiveEligible || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      const latest = entries[entries.length - 1];
      if (latest) setInView(latest.isIntersecting);
    });
    observer.observe(column.current);
    return () => observer.disconnect();
  }, [archiveEligible]);
  const archiveVisible = inView && motion !== "exit";
  const archiveDescriptor = useArchiveDescriptor(sessionId, card.tab.id, archiveEligible && archiveVisible, archiveKind);
  const preparationDeadline = archiveEligible && !dormantDescription ? conversationPreparationDeadline(card) : null;
  const preparingConversation = useConversationPreparation(preparationDeadline);
  const transcriptEvents = recordKey ? recordLoaded ? record.events : EMPTY_EVENTS : events;
  const optimisticMessages = useComposerStore((state) => state.dashboardOptimisticMessagesBySession[sessionId] ?? EMPTY_OPTIMISTIC_MESSAGES);
  const collapseOptimisticMessages = useComposerStore((state) => state.collapseDashboardOptimisticMessages);
  const requestOptimisticRetry = useComposerStore((state) => state.requestDashboardOptimisticRetry);
  const retryBusy = useComposerStore(state => dashboardRetryBusy(state, sessionId));
  const peerLabel = card.windowLabel && card.windowLabel !== windowLabel() ? card.windowLabel : null;
  const [receiver, setReceiver] = useState<{ label: string; present: boolean; failed: boolean } | null>(null);
  const receiverPresent = !peerLabel || (receiver?.label === peerLabel && receiver.present);
  const receiverReason = receiver?.label !== peerLabel ? "移動先のウィンドウを確認しています"
    : receiver.failed ? "移動先のウィンドウを確認できません" : "移動先のウィンドウが見つかりません";
  useEffect(() => {
    if (!peerLabel) return;
    let alive = true, inFlight = false;
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        // The conversation index can be cached. Confirm the receiver independently.
        const fragments = await delegationReadWithTimeout(getWindowFragments());
        if (alive) setReceiver({ label: peerLabel, present: Array.isArray(fragments) && fragments.some(fragment => fragment.window_label === peerLabel), failed: !Array.isArray(fragments) });
      } catch {
        if (alive) setReceiver({ label: peerLabel, present: false, failed: true });
      } finally { inFlight = false; }
    };
    void refresh();
    const interval = window.setInterval(() => { if (!document.hidden) void refresh(); }, 3000);
    return () => { alive = false; window.clearInterval(interval); };
  }, [peerLabel]);
  const reducedMotion = useReducedMotion();
  const displayState = resolveDisplayState(card);
  const stateTooltip = stateLabels(displayState, isAgentCard(card)).tooltip;
  const eventOutputAt = transcriptEvents.reduce((latest, event) => (
    event.kind.type === "agentMessage" || event.kind.type === "toolEnd" || event.kind.type === "error"
      ? Math.max(latest, event.occurredAt)
      : latest
  ), 0);
  const lastOutputAt = card.volatileMetadata?.backendLastOutputAt ?? (eventOutputAt || null);
  const elapsedMinutes = card.noUpdateMinutes ?? activityAgeMinutes(card.lastActivityAt, now);
  const elapsedText = elapsedMinutes === null
    ? ""
    : displayState === "noUpdate"
      ? dashboardStrings.noUpdateFor(elapsedMinutes)
      : card.telemetryHealth === "live" ? dashboardStrings.lastActivityAgo(elapsedMinutes) : dashboardStrings.elapsed(elapsedMinutes);
  const instrument = instrumentLineFromTelemetry(
    card.telemetry,
    card.metadata?.agentSessionId ?? card.brief?.agentSessionId ?? card.tab.agentSessionId,
  );

  const activity = dashboardActivity(card);
  const breadcrumb = dashboardStrings.breadcrumb(card.workspace.name, card.paneIndex + 1, card.tabIndex + 1);
  const nameTitle = [
    peerLabel ? [card.label, dashboardStrings.peerWindow].join(" · ") : card.label,
    breadcrumb,
    activity !== displayStateLabel(displayState) && activity,
    elapsedText,
    card.telemetryHealth === "ended" && dashboardStrings.telemetryEnded,
    instrument,
  ].filter(Boolean).join("\n");
  const pinLabel = pinned ? dashboardStrings.chatColumnUnpinAriaLabel : dashboardStrings.chatColumnPinAriaLabel;
  const doneLabel = card.manualDoneAt === undefined ? dashboardStrings.markDoneButton : dashboardStrings.unmarkDoneButton;
  const jumpLabel = dormantDescription ? "会話を再開" : peerLabel ? "別ウィンドウでこのタブを開く" : "元の画面でこのタブを開く";

  const archiveEcho = useCallback((messages:readonly {text:string;occurredAt:number}[])=>collapseOptimisticMessages(sessionId,messages),[collapseOptimisticMessages,sessionId]);
  useEffect(() => {
    if (archiveEligible) return;
    const transcriptMessages = transcriptEvents.flatMap((event) => (
      event.kind.type === "userMessage" ? [{ text: event.kind.text, occurredAt: event.occurredAt, occurrenceId: event.eventId, keepImages: true }] : []
    ));
    if (transcriptMessages.length) collapseOptimisticMessages(sessionId, transcriptMessages);
  }, [collapseOptimisticMessages, transcriptEvents, sessionId, archiveEligible]);

  return <article ref={column}
    data-dashboard-chat-column={card.tab.id}
    data-dashboard-chat-column-motion={motion ?? "idle"}
    data-active={active ? "true" : "false"}
    data-dashboard-chat-drop-target="true"
    style={columnColor ? { "--cmux-chat-column-color": columnColor } as CSSProperties : undefined}
    className={`cmux-dashboard-chat-column${active ? " is-active" : ""}${dragging ? " is-drag-source" : ""}${dropPreview ? " is-drop-existing" : ""}${motion ? ` is-${motion}` : ""}`}
    onPointerDown={onActivate}
    onKeyDownCapture={event => {
      tabFromBadge.current = event.key === "Tab" && (event.target as Element).matches("[data-dashboard-background-work]")
        ? event.target : null;
    }}
    onFocusCapture={event => {
      const leavingBadge = tabFromBadge.current !== null && tabFromBadge.current === event.relatedTarget;
      tabFromBadge.current = null;
      if (!leavingBadge && !event.target.closest("[data-dashboard-background-work]")) onActivate();
    }}
  >
    <header
      className="cmux-dashboard-chat-header"
      data-dashboard-column-drag-handle="true"
      tabIndex={0}
      role="group"
      aria-label={`${card.label} の会話。Alt+左矢印またはAlt+右矢印で並べ替え`}
      onClick={onActivate}
      onKeyDown={onReorderKeyDown}
    >
      <div className="cmux-dashboard-chat-header-lane"><div className="cmux-dashboard-chat-header-content">
      <div className="cmux-dashboard-chat-identity">
        <span className="cmux-dashboard-chat-color" aria-hidden="true" />
        <strong title={nameTitle} aria-label={nameTitle} data-dashboard-breadcrumb={breadcrumb} data-dashboard-instrument={instrument ? card.tab.id : undefined}>{card.label}</strong>
        {card.windowLabel && card.windowLabel !== windowLabel() ? <DashboardGlyph icon={PanelsTopLeft} label={dashboardStrings.peerWindow} className="cmux-dashboard-peer-window" /> : null}
        <div className="cmux-dashboard-chat-header-meta" title={stateTooltip}>
          <DashboardStatusMark showUnknown state={card.neverStarted ? "notStarted" : displayState} label={card.neverStarted ? dashboardStrings.stateNotStarted : stateTooltip} />
          <BackgroundWorkBadge card={card} />
          {card.manualDoneAt !== undefined ? <span data-dashboard-manual-done={card.tab.id}><DashboardStatusMark state="acknowledged" label={dashboardStrings.manualDoneBadge} /></span> : null}
          {card.stall && (card.telemetryHealth !== "live" || card.stall.reason !== "no_output") ? <DashboardStatusMark state={card.stall.reason === "pty_dead" ? "stopped" : "noUpdate"} label={stallLabel(card.stall.reason, activityAgeMinutes(card.stall.since, now))} className="cmux-dashboard-chat-header-stall" /> : null}
        </div>
      </div>
      <ColumnActions>
        {!launcher && <div ref={setHeader} className="cmux-dashboard-header-navigation" />}
        <button type="button" data-dashboard-chat-column-pin={card.tab.id} className="cmux-dashboard-chat-header-action cmux-dashboard-chat-header-btn"
          aria-pressed={pinned} aria-label={pinLabel} title={pinLabel}
          onClick={(event) => { event.stopPropagation(); onTogglePin(); }}>
          {pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
        </button>
        <button type="button" data-dashboard-manual-done-toggle={card.tab.id} className="cmux-dashboard-chat-header-action cmux-dashboard-chat-header-btn"
          aria-pressed={card.manualDoneAt !== undefined} aria-label={doneLabel} title={doneLabel}
          onClick={(event) => {
            event.stopPropagation();
            const store = useSessionAttentionStore.getState();
            if (card.manualDoneAt !== undefined) store.clearDoneMark(card.tab.id);
            else {
              store.markDone(card.tab.id, Date.now());
              if (card.attention?.attentionId) store.markSeen(card.tab.id, card.attention.attentionId);
            }
          }}>
          <Check aria-hidden="true" />
        </button>
        <button type="button" className="cmux-dashboard-chat-header-action cmux-dashboard-chat-header-btn" data-dashboard-open-tab=""
          aria-label={jumpLabel} disabled={!receiverPresent} title={receiverPresent ? jumpLabel : receiverReason}
          onClick={(event) => { event.stopPropagation(); onJump(); }}>
          {dormantDescription ? <RotateCcw aria-hidden="true" /> : <ExternalLink aria-hidden="true" />}
        </button>
        <button type="button" data-dashboard-chat-column-close={card.tab.id} className="cmux-dashboard-chat-column-close cmux-dashboard-chat-header-btn"
          aria-label="会話の表示を閉じる" title="会話の表示を閉じる"
          onClick={(event) => { event.stopPropagation(); onClose(); }}>
          <EyeOff aria-hidden="true" />
        </button>
        {!card.windowLabel && motion !== "exit" && <CloseDashboardTab card={card} />}
      </ColumnActions>
      </div></div>
    </header>
    {launcher ? <div className="cmux-dashboard-chat-column-body" data-dashboard-launcher="true">
      <ErrorBoundary>
        <LauncherPane workspaceId={workspaceId} paneId={paneId} tabId={card.tab.id} sessionId={sessionId}
          cwd={card.tab.cwd ?? card.pane.cwd} isActive={active && motion !== "exit"}
          onDashboardLaunch={create => launchInColumn(card, create, onLauncherReplaced)} />
      </ErrorBoundary>
    </div> : <div className="cmux-dashboard-chat-column-body">
      {dormantDescription ? <p><DashboardGlyph icon={Info} label={dormantDescription} /></p> : null}
      {recordKey && !recordLoaded ? <p role="status" aria-label="会話を読み込み中" aria-busy="true">
        <span className="cmux-dashboard-chat-preparing"><LoaderCircle aria-hidden="true" /></span>
      </p> : null}
      {recordLoaded && record.error ? <p role="alert">{record.error}</p> : null}
      {card.tab.type === "web" && card.windowLabel
        ? <p><DashboardGlyph icon={Info} label={PEER_WEB_TRANSCRIPT_UNAVAILABLE} /></p>
        : webTranscript
        ? <WebTranscriptStatus entry={webTranscript} onRefresh={onRefreshWebTranscript} />
        : !recordKey && !card.beforeFirstInstruction && card.telemetryHealth !== "live" && card.telemetryHealth !== "ended"
          ? <DashboardTelemetryFallback card={card} now={now} quiet={archiveEligible} />
          : null}
      <ColumnNavigation.Provider value={navigation}>
      <ChatTranscript
        compact
        preparationDeadline={preparationDeadline}
        beforeFirstInstruction={!recordKey && card.beforeFirstInstruction}
        events={transcriptEvents}
        sessionId={card.tab.sessionId}
        tabId={card.tab.id}
        displayState={displayState}
        turnStartedAt={card.brief?.telemetryHealth === "live" && card.brief.autonomy?.turnState === "active"
          ? card.brief.autonomy.turnStartedAt : undefined}
        dashboardSentAt={card.dashboardSentAt}
        agentKind={card.agentKind ?? "none"}
        recordUnsupported={isRecordlessAgentKind(terminalAgentKind(card))}
        lastOutputAt={lastOutputAt}
        telemetryHealth={recordKey ? "ended" : card.telemetryHealth}
        targetEventId={active ? targetEventId : null}
        targetEventRequest={active ? targetEventRequest : 0}
        syntheticSource={active ? syntheticSource : null}
        detailLoaded={recordKey ? recordLoaded : detailLoaded}
        linkContext={linkContext}
        archiveEnabled={archiveEligible}
        archiveVisible={archiveVisible}
        archiveDescriptor={archiveEligible ? archiveDescriptor : null}
        onArchiveUserMessages={archiveEcho}
      />
      </ColumnNavigation.Provider>
      {optimisticMessages.length ? <div className="cmux-dashboard-optimistic-messages" aria-live="polite">
        {optimisticMessages.map((message) => <div
          key={message.id}
          data-dashboard-optimistic-message={message.id}
          data-delivery-state={message.state}
          data-optimistic-motion={reducedMotion ? undefined : "true"}
          className={`cmux-dashboard-msg is-user is-optimistic is-${message.state}${reducedMotion ? "" : " is-optimistic-motion"}`}
        >
          <div className="cmux-dashboard-msg-who"><DashboardStatusMark state={message.state === "sent" && message.error ? "unknown" : message.state} label={message.state === "sending" ? dashboardStrings.composerMessageSending : message.state === "sent" ? message.error ? dashboardStrings.dispatchUnconfirmed : dashboardStrings.composerMessageSent : dashboardStrings.composerMessageFailed} /></div>
          <OptimisticContent message={message} />
          {message.state === "failed" ? <div className="cmux-dashboard-optimistic-retry">
            <span>{message.error ?? dashboardStrings.composerMessageFailed}</span>
            {canRetryDashboardMessage(message) ? <button type="button" disabled={retryBusy} onClick={() => requestOptimisticRetry(sessionId, message.id)}>{dashboardStrings.composerRetry}</button> : null}
          </div> : null}
        </div>)}
      </div> : null}
      {!webTranscript && !recordKey && card.telemetryHealth !== "ended" ? <QuestionCard
        preparingConversation={preparingConversation}
        brief={card.brief}
        events={events}
        targetLabel={`${card.workspace.name} › ${card.label}`}
        onFocusComposer={onFocusComposer}
        sessionId={card.tab.sessionId}
        attention={card.attention}
      /> : null}
    </div>}
    {!launcher && <div ref={setFooter} className="cmux-dashboard-footer-navigation" />}
    {composer}
  </article>;
}

/**
 * What a Web column can say about its own freshness.
 *
 * The turns come from reading the page, not from a session log, so the column
 * states when it read and lets the reader force another one. Without this the
 * bubbles' clock times (all stamped at the first read) would be the only hint,
 * and they would read as message times.
 */
function WebTranscriptStatus({ entry, onRefresh }: {
  entry: WebPaneTranscriptEntry;
  onRefresh?: () => void;
}) {
  const clock = entry.fetchedAt
    ? new Date(entry.fetchedAt).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })
    : null;
  const notes = [
    entry.signedOut ? dashboardStrings.webTranscriptSignedOut : null,
    entry.generating ? dashboardStrings.webTranscriptGenerating : null,
    entry.truncated ? dashboardStrings.webTranscriptTruncated : null,
  ].filter((note) => note !== null);
  return <div className="cmux-dashboard-web-transcript-status" data-dashboard-web-transcript-status="true" title={[dashboardStrings.webTranscriptSource, ...notes].join(" · ")} aria-label={dashboardStrings.webTranscriptSource}>
    <DashboardGlyph icon={Globe} label={dashboardStrings.webTranscriptSource} className="cmux-dashboard-web-transcript-source" />
    <span className="cmux-dashboard-web-transcript-when" title={clock ? dashboardStrings.webTranscriptFetchedAt(clock) : dashboardStrings.webTranscriptLoading} aria-label={clock ? dashboardStrings.webTranscriptFetchedAt(clock) : dashboardStrings.webTranscriptLoading}>
      {clock ? <><span aria-hidden="true">{clock}</span></> : <DashboardStatusMark state="running" label={dashboardStrings.webTranscriptLoading} />}
    </span>
    {notes.map((note) => <span key={note} className="cmux-dashboard-web-transcript-note" title={note}>{note === dashboardStrings.webTranscriptGenerating ? <DashboardStatusMark state="running" label={note} /> : note === dashboardStrings.webTranscriptSignedOut ? <DashboardStatusMark state="unknown" label={note} /> : <DashboardGlyph icon={Info} label={note} />}</span>)}
    {entry.error ? <span className="cmux-dashboard-web-transcript-error" role="alert">{entry.error}</span> : null}
    {onRefresh ? <DashboardIconButton icon={RotateCcw} label={dashboardStrings.webTranscriptRefresh}
      className="cmux-dashboard-chat-header-action"
      data-dashboard-web-transcript-refresh="true"
      disabled={entry.loading}
      onClick={(event) => { event.stopPropagation(); onRefresh(); }}
    /> : null}
  </div>;
}
