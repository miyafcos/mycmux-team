import { DASHBOARD_INBOX_COLUMN_ID } from "../../stores/dashboardViewStore";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from "react";
import { LocalImages } from "./AttachmentImages";
import { ImagePlus, MessageSquareReply, Info, Send, Target } from "lucide-react";
import { DashboardCount, DashboardGlyph, DashboardIconButton, DashboardStatusMark } from "./DashboardUi";

import { handleSocketCommand } from "../layout/socketCommands";
import { SocketCommandDeadlineError } from "../../lib/socketCommandWindows";
import { freezeExpectation, type LiveSessionBrief, type TranscriptDescriptor } from "../../lib/livebrief";
import { IMAGE_PATH_LINE } from "../../lib/composerMessageMatch";
import { noteHumanSent } from "../../lib/humanSent";
import { isScreenDocked, screenDockRevision } from "../../lib/settingsDock";
import { isMacPlatform } from "../../lib/keybindings";
import { useLiveBriefStore } from "../../stores/liveBriefStore";
import { DASHBOARD_IMAGE_DRAFT_WARNING, isStaleEmptyAnswer, sameAnswerConversation, useComposerStore, type ComposerCommandKind, type ComposerRetryTarget, type DashboardOptimisticMessage } from "../../stores/composerStore";
import { usePaneDragStore } from "../../stores/paneDragStore";
import { useToastStore } from "../../stores/toastStore";
import { useReportInboxStore, type ReportDispatchDelivery } from "../../stores/reportInboxStore";
import { createBatch, sealBatch, type DispatchBatch as SealedDispatchBatch } from "../../lib/dispatchBatch";
import { buildComposerPayload, resolveComposerAgentLabelKind, resolveComposerTarget, type ComposerTargetInput } from "../../lib/composerSend";
import { COMPOSER_MAX_HEIGHT, COMPOSER_MIN_HEIGHT, COMPOSER_NEWLINE_HINT, COMPOSER_SEND_LABEL, COMPOSER_STOP, CONVERSATION_PLACEHOLDER, composerModelLabel, TARGET_LABEL } from "../composer/composerLook";
import { canStopReply, endReplyStop, isStopping, stopReply, useReplyStopStore } from "../../lib/interruptConversation";
import { useThemeStore } from "../../stores/themeStore";
import { conversationTextSize } from "../layout/themeVars";
import { resolveAgentConversationKind } from "../../lib/agentConversationKind";
import "../composer/composer.css";
import { trialAgentNames, type TrialAgent } from "../../lib/agentWireProduct";
import type { DashboardCardModel } from "./dashboardModel";
import { resolveDisplayState } from "./dashboardModel";
import { snapshotImageTargets } from "./replyImageTargets";
import { buildDashboardMentionCandidates, unavailableMentionReason } from "./dashboardMentionCandidates";
import {
  describeMentionToken,
  filterMentionCandidates,
  findMentionQuery,
  mentionTokenFromCandidate,
  mentionTokenFromRecipient,
  removeMentionQuery,
  resolveMentionRecipients,
  resolveSealedMentionRecipients,
  type MentionMenuCandidate,
  type MentionRecipient,
  type MentionToken,
} from "../../lib/mentionModel";
import {
  checkReplyImages, clipboardReplyImages, droppedReplyImages, droppedReplyPaths,
  REPLY_IMAGE_DROP, REPLY_IMAGE_LIMIT, replyImageAccept, restoreStoppedDraft, unwrittenTargetChange, useStoppedDraftNotice, withReplyImages, joinAnswerImagePaths,
} from "./replyImages";
import { addPathsToDraft, attachedImagesLast, caretAfterAppend, caretOf, compositionGate, pastedFiles } from "../composer/draftImages";
import { dashboardStrings } from "./dashboardStrings";
import {
  canSendIntervention,
  interventionResultText,
  isInterventionAccepted,
  isInterventionConflict,
  resolveComposerRoute,
  runIntervention,
} from "./interventionRouting";
import { NextActionSuggestions, type NextAction } from "./NextActionSuggestions";
import { isInitialQuestionReadFailure } from "./QuestionCard";
import { useJustAnswered } from "./TerminalAnswerRow";
import { findOwnAnswer, submitAskQuestionText } from "./askQuestionRouting";
import { screenContentKey } from "../../lib/askQuestionScan";
import { useAskQuestionStore } from "../../stores/askQuestionStore";
import { useSessionAttentionStore, type SessionAttention } from "../../stores/sessionAttentionStore";
import { agentTabSlashCommandOpensTerminal, isAgentTabSlashCommand } from "../terminal/agentTabSlashCommand";
import { skillsApi, type SkillCatalog } from "../../lib/skillsApi";
import { agentTabStrings } from "../terminal/agentTabStrings";
import {
  agentTabSlashEnterAction, agentTabSlashQuery, buildAgentTabSlashCandidates,
  completeAgentTabSlashCommand, filterAgentTabSlashCandidates, loadAgentTabSlashSkills,
  readAgentTabSlashRecent, rememberAgentTabSlashCommand, type AgentTabSlashSuggestion,
} from "../terminal/agentTabSlashSuggest";

/** pane.send_text (送達確認つき送信) の戻り。確認できたときだけ confirmed が true。 */
interface PaneSendTextOutcome {
  confirmed?: boolean;
  reason?: string;
  sent?: boolean;
  message?: string;
  textWritten?: boolean;
  restoreDraft?: boolean;
  enterWritten?: boolean;
  writeMayHaveOccurred?: boolean;
  checkDelivery?: () => Promise<string | null | undefined>;
}

interface ComposerNote {
  text: string;
  error: boolean;
  questionHint?: boolean;
  instruction?: boolean;
  /** The bubble of the failed send says the same words, with its button to send again. */
  inBubble?: boolean;
}

type DeliveryState = ReportDispatchDelivery["state"];
type DispatchDelivery = ReportDispatchDelivery & { recipient: MentionRecipient; targetChanged?: boolean; restoreDraft?: boolean };

interface ComposerDispatchBatch {
  batchId: string;
  /** Canonical membership/receipt contract; it is sealed before the first write. */
  sealedBatch: SealedDispatchBatch;
  commandKind: ComposerCommandKind;
  text: string;
  draft: string;
  images: readonly File[];
  /** Membership is sealed at GO. Retry never expands @動いてる全員 again. */
  members: MentionRecipient[];
  retryTargets: ReadonlyMap<string, ComposerRetryTarget>;
  deliveries: Record<string, DispatchDelivery>;
}

let nextBatchSequence = 1;
const EMPTY_MENTION_TOKENS: MentionToken[] = [];
const NO_IMAGES: readonly File[] = [];
const WINDOW_DELIVERY_UNKNOWN = "届いたか確認できません。端末を確かめてください。";
const ANSWER_TAKES_NO_FILES = "質問への答えには添付できません。";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function memberKey(member: MentionRecipient): string {
  return `${member.logicalSessionId}:${member.sessionId}`;
}

function replyConversationId(card: DashboardCardModel, displayed?: TranscriptDescriptor, brief = card.brief) {
  const { tab, metadata, volatileMetadata } = card;
  const current = displayed?.ptySessionId === tab.sessionId ? displayed : undefined;
  return current?.expectedAgentSessionId || brief?.agentSessionId || volatileMetadata?.liveAgentSessionId
    || metadata?.agentSessionId || metadata?.claudeSessionId || tab.agentSessionId || tab.claudeSessionId || null;
}

// A saved tab ID may describe a previous conversation. An unbound first send
// must stay unpinned; explicit null is reserved for a retry to a shell.
function observedMessageTarget(card: DashboardCardModel, brief = card.brief) {
  if (brief && brief.ptySessionId === card.tab.sessionId && brief.telemetryHealth === "live"
    && brief.agentKind && brief.agentSessionId) {
    return { expectedAgentKind: brief.agentKind, expectedAgentSessionId: brief.agentSessionId };
  }
  const live = card.volatileMetadata;
  if (live?.liveAgentKind && live.liveAgentSessionId) {
    return { expectedAgentKind: live.liveAgentKind, expectedAgentSessionId: live.liveAgentSessionId };
  }
}

// The same tab and PTY can host another conversation after /clear or resume.
// Ordinary activity may advance revisions. An answer belongs to one exact prompt.
function captureRetryTarget(card: DashboardCardModel, displayed?: TranscriptDescriptor, brief = card.brief): ComposerRetryTarget {
  const { tab, metadata, volatileMetadata } = card;
  const current = displayed?.ptySessionId === tab.sessionId ? displayed : undefined;
  const id = replyConversationId(card, displayed, brief);
  const kind = current?.expectedAgentKind || brief?.agentKind || volatileMetadata?.liveAgentKind
    || metadata?.agentKind || tab.agentKind || null;
  const prompt = brief?.telemetryHealth === "live" && brief.operationalState === "needsHuman"
    ? [brief.promptEventId, brief.promptHash, brief.ptyInputRevision, brief.sourceRevision] : null;
  return {
    binding: JSON.stringify([tab.id, tab.sessionId, kind, id, brief?.ptyInstanceId, brief?.ptyGeneration,
      brief?.agentKind, brief?.agentSessionId, volatileMetadata?.liveAgentKind, volatileMetadata?.liveAgentSessionId,
      metadata?.agentKind, metadata?.agentSessionId, metadata?.claudeSessionId, tab.agentKind, tab.agentSessionId, tab.claudeSessionId, prompt]),
    guard: { expectedAgentKind: id ? kind : null, expectedAgentSessionId: id },
  };
}

// No Enter was sent. The editor owns the message again, so a second retry from the bubble is unsafe.
function retractStoppedMessage(sessionId: string, messageId: string) {
  useComposerStore.setState(state => {
    const messages = state.dashboardOptimisticMessagesBySession[sessionId];
    const stopped = messages?.find(message => message.id === messageId);
    if (!stopped) return state;
    const dashboardSentAtBySession = { ...state.dashboardSentAtBySession };
    if (dashboardSentAtBySession[sessionId] === stopped.createdAt) delete dashboardSentAtBySession[sessionId];
    return {
      dashboardSentAtBySession,
      dashboardOptimisticMessagesBySession: {
        ...state.dashboardOptimisticMessagesBySession, [sessionId]: messages.filter(message => message !== stopped),
      },
    };
  });
}

function possiblyWritten(delivery: ReportDispatchDelivery): boolean {
  return delivery.state === "confirmed" || delivery.state === "unconfirmed";
}

function canRetryDelivery(delivery: Omit<DispatchDelivery, "recipient">): boolean {
  return !delivery.targetChanged && !delivery.restoreDraft && (delivery.state === "failed" || delivery.state === "blocked");
}

function deliveryLabel(state: DeliveryState): string {
  if (state === "pending") return dashboardStrings.dispatchPending;
  if (state === "confirmed") return dashboardStrings.dispatchConfirmed;
  if (state === "unconfirmed") return dashboardStrings.dispatchUnconfirmed;
  if (state === "blocked") return dashboardStrings.dispatchBlocked;
  return dashboardStrings.dispatchFailed;
}

function dashboardComposerInput(card: DashboardCardModel, agentKind?: string): ComposerTargetInput {
  const commandArgv = card.tab.commandArgv;
  return {
    command: commandArgv?.[0] ?? card.tab.lastProcess ?? card.pane.lastProcess ?? "",
    args: commandArgv?.slice(1),
    agentId: card.tab.agentId ?? card.pane.agentId,
    agentKind: agentKind ?? card.tab.agentKind ?? card.pane.agentKind,
    launchEnv: card.tab.launchEnv ?? card.pane.launchEnv,
    processTitle: card.volatileMetadata?.processTitle,
    live: card.volatileMetadata,
  };
}

// A switch submitted in a column may be followed from the inbox or another column.
const switchingConversations = new Map<string, string>();

function codexImageAnswer(brief: LiveSessionBrief | undefined, text: string) {
  return brief?.agentKind === "codex" && canSendIntervention(brief) && IMAGE_PATH_LINE.test(text.slice(text.lastIndexOf("\n") + 1)) ? brief : undefined;
}

async function sendDashboardMessage(
  card: DashboardCardModel, text: string, observed: ComposerRetryTarget["guard"] | undefined, retry?: ComposerRetryTarget,
  question?: LiveSessionBrief,
): Promise<PaneSendTextOutcome | null> {
  const { sessionId, id } = card.tab;
  const guard = retry?.guard ?? observed;
  if (question) {
    const answer = freezeExpectation(question);
    if (!answer || answer.ptySessionId !== sessionId || guard?.expectedAgentSessionId !== answer.agentSessionId
      || guard?.expectedAgentKind !== "codex") {
      return { sent: false, restoreDraft: true, message: dashboardStrings.questionGuardConflict };
    }
    // Keep the path boundaries until the owner's terminal confirms each image.
    const outcome = await handleSocketCommand("pane.send_text", {
      sessionId, ...guard, text, enter: true, codexImageAnswer: answer,
    }) as PaneSendTextOutcome;
    return outcome.sent === false && !outcome.enterWritten ? { ...outcome, restoreDraft: true } : outcome;
  }
  const binding = guard?.expectedAgentSessionId && JSON.stringify([id, card.brief?.ptyInstanceId, card.brief?.ptyGeneration,
    guard.expectedAgentKind, guard.expectedAgentSessionId]);
  // Only the next fresh message can follow a switch before the monitor catches up.
  const switching = !retry && binding && switchingConversations.get(sessionId) === binding;
  switchingConversations.delete(sessionId);
  const target = resolveComposerTarget(dashboardComposerInput(card));
  const outcome = await handleSocketCommand("pane.send_text", {
    sessionId,
    ...(switching ? { expectedAgentKind: guard?.expectedAgentKind } : guard),
    text: buildComposerPayload({ text, target }).body,
    enter: true,
  }) as PaneSendTextOutcome | null;
  if (binding && (outcome?.confirmed || outcome?.enterWritten) && isAgentTabSlashCommand(text)
    && /^\/(?:clear|new|reset|resume|continue|branch)(?:\s|$)/.test(text.trim())) {
    if (switchingConversations.size >= 128) switchingConversations.delete(switchingConversations.keys().next().value!);
    switchingConversations.set(sessionId, binding);
  }
  return outcome;
}

// A failed transcript read can mark a live terminal as ended and hide its
// question card. Only keep a screen backed by this terminal's input request.
function screenQuestionBlock(sessionId: string, brief: LiveSessionBrief | undefined, attention: SessionAttention | undefined) {
  if (brief?.telemetryHealth !== "ended") return dashboardStrings.composerBlockedByAskQuestion;
  return brief.telemetryDetail === "readFailed" && brief.ptySessionId === sessionId
    && attention?.sessionId === sessionId && attention.sessionEpoch === brief.ptyGeneration && attention.kind === "input"
    ? dashboardStrings.askQuestionUseTerminal : null;
}

// Saving images and dispatching earlier recipients can outlive the render.
function currentScreenQuestionBlock(sessionId: string) {
  if (!useAskQuestionStore.getState().bySession[sessionId]?.screen) return null;
  return screenQuestionBlock(sessionId, useLiveBriefStore.getState().briefsBySession[sessionId],
    useSessionAttentionStore.getState().attentionBySession[sessionId]);
}

function unconfirmedSendText(reason: string | undefined): string {
  if (reason === "target_unmounted") return dashboardStrings.sendUnverifiedTargetUnmounted;
  if (reason === "submit_unconfirmed") return dashboardStrings.sendSubmitUnconfirmed;
  return dashboardStrings.sendUnverified;
}

/**
 * Dashboard command composer. Direct reply remains exactly one selected session;
 * one or more structured @ nodes switch the route into a sealed batch.
 */
export function TrialReplyComposer({ agent = "codex", draft, readOnly, canSend, sending, label, onChange, onSend }: {
  /** The conversation's agent (default Codex): its name is in the field's label. */
  agent?: TrialAgent;
  draft: string;
  readOnly: boolean;
  canSend: boolean;
  sending: boolean;
  label: string;
  onChange: (draft: string) => void;
  onSend: () => void;
}) {
  const composing = useRef(false);
  const disabled = !canSend || !draft.trim();
  return <form className="trial-conversation__reply cmux-composer-shell" onSubmit={event => {
    event.preventDefault();
    if (!composing.current && !disabled) onSend();
  }}>
    <textarea className="cmux-composer-field" aria-label={`${trialAgentNames[agent]} への入力`} rows={3} value={draft} readOnly={readOnly}
      onChange={event => onChange(event.target.value)}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }}
      onKeyDown={event => {
        if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
          // The window can bind Enter to closing a tab. Let the IME keep its default action.
          event.stopPropagation();
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composing.current) return;
          event.preventDefault();
          if (!disabled) onSend();
        }
      }} />
    <button type="submit" className="cmux-composer-send" disabled={disabled}>{sending ? "確認中…" : label}</button>
  </form>;
}

export function ReplyComposer({ inbox = false, card, inputRef, mentionTargets, questionActive = false, showSuggestions = true, tabSessionId, tabAgentKind, onSlashCommandSent, beforeSend, displayed, switchPending = false, showsSentBubbles = false }: {
  displayed?: TranscriptDescriptor;
  switchPending?: boolean;
  inbox?: boolean;
  card: DashboardCardModel | null;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** Always all workspace cards, never a search-filtered subset. */
  mentionTargets: readonly DashboardCardModel[];
  /** QuestionCard owns active questions, so suggestions never duplicate it. */
  questionActive?: boolean;
  showSuggestions?: boolean;
  tabSessionId?: string;
  /** The tab's actual agent kind, separate from its payload format. */
  tabAgentKind?: string;
  /** Reuse the tab's terminal-view action after a slash command reaches the writer. */
  onSlashCommandSent?: () => void;
  /** The last look at the target before anything is typed into it; a refusal is handled like the terminal's own. */
  beforeSend?: () => Promise<PaneSendTextOutcome | null>;
  /** The conversation above this input draws the bubbles of what was sent, so a failed send is told there and not here too. */
  showsSentBubbles?: boolean;
}) {
  const sessionId = inbox ? DASHBOARD_INBOX_COLUMN_ID : card?.tab.sessionId ?? null;
  const stoppedNotice = useStoppedDraftNotice(sessionId);
  const brief = useLiveBriefStore((state) => (sessionId ? state.briefsBySession[sessionId] : undefined));
  const draft = useComposerStore((state) => (sessionId ? state.draftBySession[sessionId] ?? "" : ""));
  const conversationGuard = displayed && displayed.ptySessionId === sessionId ? {
    expectedAgentKind: displayed.expectedAgentKind,
    expectedAgentSessionId: displayed.expectedAgentSessionId,
  } : undefined;
  const dashboard = tabSessionId === undefined;
  const mac = isMacPlatform();
  const sharedImages = useComposerStore(state => sessionId ? state.dashboardImagesBySession[sessionId] ?? NO_IMAGES : NO_IMAGES);
  const images = dashboard ? sharedImages : NO_IMAGES;
  const imageInColumn = !dashboard && sharedImages.length > 0;
  const missingTargetWithDraft = useComposerStore(state => !sessionId && !!tabSessionId && Boolean(
    state.draftBySession[tabSessionId] || state.dashboardImagesBySession[tabSessionId]?.length || state.mentionTokensBySession[tabSessionId]?.length
  ));
  const setImages = useComposerStore(state => state.setDashboardImages);
  const imageInput = useRef<HTMLInputElement>(null);
  const imageWork = useRef(false);
  const [readingImages, setReadingImages] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);
  const storedTokens = useComposerStore((state) => (sessionId ? state.mentionTokensBySession[sessionId] : undefined));
  const tokens = storedTokens ?? EMPTY_MENTION_TOKENS;
  const commandKind = useComposerStore((state) => (sessionId ? state.commandKindBySession[sessionId] ?? "plain" : "plain"));
  const questionGuard = useComposerStore((state) => (sessionId ? state.questionGuardBySession[sessionId] : undefined));
  const setDraft = useComposerStore((state) => state.setDraft);
  const clearDraft = useComposerStore((state) => state.clearDraft);
  const addMentionToken = useComposerStore((state) => state.addMentionToken);
  const removeMentionToken = useComposerStore((state) => state.removeMentionToken);
  const clearMentionTokens = useComposerStore((state) => state.clearMentionTokens);
  const setCommandKind = useComposerStore((state) => state.setCommandKind);
  const setQuestionGuard = useComposerStore((state) => state.setQuestionGuard);
  const dashboardRetryRequest = useComposerStore((state) => (sessionId ? state.dashboardRetryBySession[sessionId] : undefined));
  const dashboardRetryMessage = useComposerStore((state) => {
    if (!sessionId) return undefined;
    const request = state.dashboardRetryBySession[sessionId];
    return request ? state.dashboardOptimisticMessagesBySession[sessionId]?.find((message) => message.id === request.messageId) : undefined;
  });
  const askBySession = useAskQuestionStore((state) => state.bySession);
  const ask = sessionId ? askBySession[sessionId]?.screen : undefined;
  const selectedAskBlock = sessionId && ask ? screenQuestionBlock(sessionId, brief, card?.attention) : null;
  // A question on the screen takes an answer in the user's own words, but no other message.
  const writesAnswer = !tokens.length && selectedAskBlock === dashboardStrings.composerBlockedByAskQuestion
    && card?.attention?.kind !== "approval" && Boolean(ask && findOwnAnswer(ask));
  const addDashboardOptimisticMessage = useComposerStore((state) => state.addDashboardOptimisticMessage);
  const setDashboardOptimisticMessageState = useComposerStore((state) => state.setDashboardOptimisticMessageState);
  const consumeDashboardOptimisticRetry = useComposerStore((state) => state.consumeDashboardOptimisticRetry);
  const rootRef = useRef<HTMLDivElement>(null);
  const sendOwner = useRef(Symbol());
  const sendState = useComposerStore(state => sessionId ? state.pendingBySession[sessionId]?.mode ?? false : false);
  const setSending = useCallback((mode: boolean | "drafting") => !!sessionId &&
    useComposerStore.getState().setPendingSend(sessionId, sendOwner.current, mode), [sessionId]);
  const closing = useComposerStore(state => !!sessionId && state.closingSessions.has(sessionId));
  const sending = closing || sendState !== false;
  const [focused, setFocused] = useState(false);
  const [note, setNote] = useState<ComposerNote | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuQuery, setMenuQuery] = useState("");
  const [mentionRange, setMentionRange] = useState<{ start: number; end: number } | null>(null);
  // What is written here answers the question. Inside an answer an @ is a character like any other,
  // also when the question came after it: Enter must not turn the answer to someone else.
  const answersHere = writesAnswer || !tokens.length && questionActive && canSendIntervention(brief);
  useLayoutEffect(() => {
    if (answersHere && mentionRange && mentionRange.start > 0) setMenuOpen(false);
  }, [answersHere, mentionRange]);
  const [activeMenuIndex, setActiveMenuIndex] = useState(0);
  const [batch, setBatch] = useState<ComposerDispatchBatch | null>(null);
  const dragItem = usePaneDragStore((state) => state.item);
  const dragPointer = usePaneDragStore((state) => state.pointer);
  const [dropOver, setDropOver] = useState(false);
  const slashKind = tabSessionId === undefined ? undefined : tabAgentKind ?? card?.tab.agentKind ?? card?.agentKind;
  const slashEnabled = slashKind === "claude" || slashKind === "claude-codex";
  // claude-codex keeps its skills in another home, so it is offered the built-in commands only.
  const slashSkills = slashKind === "claude";
  const [slashCatalog, setSlashCatalog] = useState<SkillCatalog | null>(() => slashSkills ? skillsApi.peek() : null);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashRecent, setSlashRecent] = useState<string[]>(() => slashEnabled ? readAgentTabSlashRecent() : []);
  const slashComposing = useRef(false);
  const [composition] = useState(compositionGate);
  const attachedCaret = useRef<[number, number] | null>(null);
  const pendingSlashCatalog = useRef<SkillCatalog | null | undefined>(undefined);
  const slashCachedCatalog = useRef<Promise<SkillCatalog | null> | null>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const slashMenuId = useId();
  const slashCandidates = useMemo(() => slashEnabled ? buildAgentTabSlashCandidates(slashSkills ? slashCatalog : null) : [],
    [slashCatalog, slashEnabled, slashSkills]);
  const slashMatches = useMemo(() => slashQuery === null ? [] : filterAgentTabSlashCandidates(slashCandidates, slashQuery, slashRecent),
    [slashCandidates, slashQuery, slashRecent]);
  const slashOpen = slashEnabled && slashQuery !== null && !slashDismissed && !menuOpen && !sending && !writesAnswer
    && slashMatches.length > 0;

  useEffect(() => {
    if (!slashEnabled) return;
    setSlashRecent(readAgentTabSlashRecent());
    if (!slashSkills) return;
    let live = true;
    setSlashCatalog(skillsApi.peek());
    // Keep the initial snapshot read for the lazy slash loader to reuse.
    slashCachedCatalog.current = skillsApi.cached();
    void slashCachedCatalog.current.then(catalog => {
      if (!live) return;
      const next = skillsApi.peek() ?? catalog;
      if (slashComposing.current) pendingSlashCatalog.current = next;
      else setSlashCatalog(next);
    }).catch(() => { /* Built-ins remain available without a catalog. */ });
    return () => { live = false; };
  }, [slashEnabled, slashSkills]);

  useEffect(() => {
    setSlashDismissed(false);
    setSlashIndex(0);
    slashComposing.current = false;
    pendingSlashCatalog.current = undefined;
  }, [sessionId, slashEnabled]);

  useEffect(() => {
    if (slashComposing.current) return;
    const query = slashEnabled ? agentTabSlashQuery(draft, inputRef.current?.selectionStart ?? draft.length) : null;
    // Fast typing stacks one update per key, and React drops the draft at its nesting limit.
    if (query !== slashQuery) setSlashQuery(query);
  }, [draft, sessionId, slashEnabled, inputRef]);

  useEffect(() => {
    if (!slashSkills || slashQuery === null || skillsApi.peek()) return;
    let live = true;
    void loadAgentTabSlashSkills(slashCachedCatalog.current ?? undefined).then(catalog => {
      if (!live || !catalog) return;
      const next = skillsApi.peek() ?? catalog;
      if (slashComposing.current) pendingSlashCatalog.current = next;
      else setSlashCatalog(next);
    });
    return () => { live = false; };
  }, [sessionId, slashSkills, slashQuery]);

  useLayoutEffect(() => {
    if (slashOpen) slashMenuRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [slashOpen, slashIndex, slashMatches]);

  const updateSlashQuery = (value: string, cursor: number, reopen = false) => {
    const cached = slashSkills ? skillsApi.peek() : null;
    if (cached && cached !== slashCatalog) setSlashCatalog(cached);
    const query = agentTabSlashQuery(value, cursor);
    if (query !== slashQuery) setSlashIndex(0);
    setSlashQuery(query);
    if (reopen) setSlashDismissed(false);
    return query;
  };

  const completeSlashCandidate = (candidate: AgentTabSlashSuggestion) => {
    const text = completeAgentTabSlashCommand(draft, candidate);
    if (sessionId) setDraft(sessionId, text);
    setSlashDismissed(true);
    inputRef.current?.focus();
    queueMicrotask(() => inputRef.current?.setSelectionRange(text.length, text.length));
  };

  const slashCommandSent = (text: string) => {
    if (slashEnabled) {
      const candidates = buildAgentTabSlashCandidates(slashSkills ? skillsApi.peek() ?? slashCatalog : null);
      setSlashRecent(rememberAgentTabSlashCommand(text, candidates, [...readAgentTabSlashRecent(), ...slashRecent]));
      if (!agentTabSlashCommandOpensTerminal(text, candidates)) return;
    }
    onSlashCommandSent?.();
  };

  const fitInput = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    const style = getComputedStyle(input);
    const border = (Number.parseFloat(style.borderTopWidth) || 0) + (Number.parseFloat(style.borderBottomWidth) || 0);
    const minimum = Number.parseFloat(style.minHeight) || COMPOSER_MIN_HEIGHT;
    const maximum = Number.parseFloat(style.maxHeight) || COMPOSER_MAX_HEIGHT;
    input.style.height = "0px";
    const height = input.scrollHeight + border;
    input.style.height = `${Math.max(minimum, Math.min(maximum, height))}px`;
    input.style.overflowY = height > maximum ? "auto" : "hidden";
  }, [inputRef]);

  const textSize = useThemeStore(state => conversationTextSize(
    state.dragPreview?.chatFontSize ?? state.chatFontSize, state.uiDensity, state.dragPreview?.uiFontScale ?? state.uiFontScale,
  ));
  useLayoutEffect(fitInput, [draft, sessionId, focused, textSize, fitInput]);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    let width = input.getBoundingClientRect().width;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      const nextWidth = input.getBoundingClientRect().width;
      if (nextWidth === width) return;
      width = nextWidth;
      fitInput();
    });
    observer?.observe(input);
    if (!observer) window.addEventListener("resize", fitInput);
    return () => {
      observer?.disconnect();
      if (!observer) window.removeEventListener("resize", fitInput);
    };
  }, [fitInput, inputRef]);

  const mentionCandidates = useMemo(() => buildDashboardMentionCandidates(mentionTargets), [mentionTargets]);
  const menuCandidates = useMemo(() => {
    const matches = new Set(filterMentionCandidates(mentionCandidates, menuQuery));
    return mentionCandidates.filter((candidate) => matches.has(candidate));
  }, [mentionCandidates, menuQuery]);
  const tokenDescriptions = useMemo(() => tokens.map((token) => {
    const current = mentionCandidates.find((candidate) => candidate.kind === token.kind && (
      token.kind === "working-all" || (candidate.kind === "session"
        && candidate.logicalSessionId === token.logicalSessionId && candidate.sessionId === token.sessionId)
    ));
    return { token, ...describeMentionToken(token, mentionCandidates), displayState: current?.displayState ?? "unknown" };
  }), [mentionCandidates, tokens]);
  const preview = useMemo(() => resolveMentionRecipients(tokens, mentionCandidates), [mentionCandidates, tokens]);
  const cardByMember = useMemo(() => {
    const result = new Map<string, DashboardCardModel>();
    for (const target of mentionTargets) result.set(`${target.tab.id}:${target.tab.sessionId}`, target);
    return result;
  }, [mentionTargets]);
  const unavailableRecipient = preview.missing.map(({ token }) => {
    if (token.kind !== "session") return null;
    const target = cardByMember.get(`${token.logicalSessionId}:${token.sessionId}`);
    return target && unavailableMentionReason(target);
  }).find(Boolean);

  const seat = card?.seat;
  const stopping = useReplyStopStore(state => !!sessionId && isStopping(state.stopping[sessionId], seat));
  const justAnswered = useJustAnswered(sessionId ?? undefined, card?.attention);
  // Work can continue while a nonblocking question is open.
  const replyRunning = Boolean(seat?.turn_active && !seat.ask?.blocking);
  useEffect(() => {
    // No seat says nothing about the reply, so only a seat may end the wait.
    if (!sessionId || !seat || replyRunning) return;
    if (useReplyStopStore.getState().stopping[sessionId]) endReplyStop(sessionId);
    setNote(previous => previous?.text === COMPOSER_STOP.failed ? null : previous);
  }, [sessionId, seat, replyRunning]);

  // 前のセッションの結果を次のセッションの欄に残さない。
  useEffect(() => {
    setNote(null);
    setImageError(null);
    setBatch(null);
    setMenuOpen(false);
  }, [sessionId]);

  const route = card ? resolveComposerRoute(brief, !card.neverStarted, card.tab.type === "web", card.attention) : null;
  const hasMentions = tokens.length > 0;
  // A mention batch does not depend on the selected card being sendable.
  const targetsSelected = !hasMentions || preview.recipients.some(recipient => recipient.sessionId === sessionId);
  const selectedAskActive = Boolean(selectedAskBlock);
  let askBlock = targetsSelected && !writesAnswer ? selectedAskBlock : null;
  for (const recipient of preview.recipients) {
    // A hidden question needs terminal guidance even if another card is visible.
    if (askBlock === dashboardStrings.askQuestionUseTerminal) break;
    if (recipient.sessionId === sessionId || !askBySession[recipient.sessionId]?.screen) continue;
    const target = cardByMember.get(memberKey(recipient));
    askBlock = screenQuestionBlock(recipient.sessionId, target?.brief, target?.attention) ?? askBlock;
  }
  const askBlocksSend = Boolean(askBlock);
  const unavailable = !sessionId || (!inbox && !hasMentions && (!card || !route || route.kind === "disabled"));
  const blocked = closing || askBlocksSend || unavailable;
  const disabledNote = askBlocksSend && !switchPending
    ? askBlock
    : !hasMentions && route?.kind === "disabled"
      ? route.reason === "webPane" ? dashboardStrings.composerWebPane : dashboardStrings.composerNotStarted
      : null;
  // Disabling a focused textarea moves the next keystroke to the page.
  // Keep the draft editable while a question blocks submission.
  const editorDisabled = unavailable || sendState === true;
  // Only a successful read of the bound conversation can retire a written answer.
  // A gap in telemetry also routes to paneSendText, so it cannot prove this.
  const liveBinding = brief?.telemetryHealth === "live" && !brief.telemetryDetail
    && brief.ptySessionId === sessionId && !!brief.agentSessionId && !!brief.agentKind
    && brief.lastSuccessfulReadAt != null;
  const sameConversation = sameAnswerConversation(questionGuard, brief);
  const reviewAnswer = commandKind === "answer-forward" && !sameConversation;
  const resolved = liveBinding && sameConversation && !questionActive && !selectedAskActive
    && !brief.pendingInputKind && !brief.pendingPrompt && !brief.promptEventId && !brief.promptHash
    && ["ready", "running", "idle"].includes(brief.operationalState);
  const emptyAnswer = reviewAnswer && !draft && !sharedImages.length;
  useLayoutEffect(() => {
    if (!sessionId || commandKind !== "answer-forward" || (!resolved && !emptyAnswer)) return;
    const composer = useComposerStore.getState();
    if (composer.questionGuardBySession[sessionId] !== questionGuard
      || useLiveBriefStore.getState().briefsBySession[sessionId] !== brief
      || (!resolved && !isStaleEmptyAnswer(composer, sessionId))) return;
    setCommandKind(sessionId, "plain");
    setQuestionGuard(sessionId, null);
  }, [sessionId, commandKind, resolved, emptyAnswer, questionGuard, brief, setCommandKind, setQuestionGuard]);
  // Keep an existing draft separate from a question that arrived mid-edit.
  // A blank field, an explicit selection or the card's guarded action opts in.
  const questionKey = writesAnswer ? JSON.stringify([sessionId, screenContentKey(ask!)])
    : targetsSelected && questionActive && !askBlocksSend
    ? JSON.stringify([sessionId, brief?.agentKind, brief?.agentSessionId, brief?.promptEventId, brief?.ptyInputRevision]) : null;
  const answering = useRef<string | null>(null);
  const tabFocus = useRef<globalThis.KeyboardEvent | null>(null);
  const clearQuestionHint = () => setNote(previous => previous?.questionHint ? null : previous);
  // Choosing Other can leave focus on the same textarea.
  useLayoutEffect(() => {
    if (questionGuard) clearQuestionHint();
  }, [questionGuard]);
  useLayoutEffect(() => {
    answering.current = null;
    clearQuestionHint();
    if (!questionKey) return;
    // Tab moves focus as the default action of keydown. A tab switch or
    // programmatic focus request must not adopt an existing draft as a reply.
    const trackTab = (event: globalThis.KeyboardEvent) => {
      tabFocus.current = event.type === "keydown" && event.key === "Tab"
        && !event.altKey && !event.ctrlKey && !event.metaKey ? event : null;
    };
    document.addEventListener("keydown", trackTab, true);
    document.addEventListener("keyup", trackTab, true);
    return () => {
      tabFocus.current = null;
      document.removeEventListener("keydown", trackTab, true);
      document.removeEventListener("keyup", trackTab, true);
    };
  }, [questionKey]);
  useLayoutEffect(() => {
    // An in-flight drop or paste already belongs to the previous draft.
    if (!draft && !images.length && !hasMentions && !readingImages && !imageWork.current) {
      answering.current = questionKey;
      clearQuestionHint();
    }
  }, [questionKey, draft, images.length, hasMentions, readingImages]);
  const selectAnswer = () => {
    if (switchPending || closing || !questionKey || reviewAnswer) return;
    answering.current = questionKey;
    if (sessionId && canSendIntervention(brief) && (commandKind !== "answer-forward" || !hasCurrentQuestionGuard())) {
      useComposerStore.getState().beginAnswer(sessionId, brief);
    }
    clearQuestionHint();
  };
  const canSubmit = !switchPending && !reviewAnswer && !imageInColumn && !unavailableRecipient && (!inbox || hasMentions) && !blocked && !sending && !readingImages && Boolean(draft.trim() || images.length);
  const currentSession = useRef(sessionId);
  const attachmentRevision = useRef(0);
  useLayoutEffect(() => {
    currentSession.current = sessionId;
    return () => { currentSession.current = null; };
  }, [sessionId]);
  useLayoutEffect(() => () => { attachmentRevision.current++; }, [sessionId, blocked, writesAnswer, sending, dashboard]);
  // Image work can outlive its column, so its own note may have nowhere to appear.
  const notifyAway = (message: string) => useToastStore.getState().pushToast(message, "warning");
  const reportDelivery = (label: string, outcome: PaneSendTextOutcome | null,
    settled: (message: string | null | undefined) => void) => {
    if (outcome?.reason !== "submit_unconfirmed") return false;
    if (outcome.checkDelivery) {
      void outcome.checkDelivery().then(message => {
        if (message) notifyAway(`「${label}」: ${message}`);
        settled(message);
      });
    } else if (outcome.message) {
      notifyAway(`「${label}」: ${outcome.message}`);
    } else return false;
    return true;
  };
  const showImageTimeout = (label: string, outcome: PaneSendTextOutcome | null): boolean => {
    if (outcome?.reason !== "image_load_unconfirmed" || !outcome.message) return false;
    if (currentSession.current === sessionId) setNote({ text: outcome.message, error: false, instruction: true });
    else notifyAway(`「${label}」: ${outcome.message}`);
    return true;
  };

  const canStartAttachment = useCallback(() => {
    if (!sessionId || currentSession.current !== sessionId || closing) return false;
    const reason = sending ? "送信の確認中は添付やドロップができません。確認が終わってからもう一度お試しください。"
      : writesAnswer ? ANSWER_TAKES_NO_FILES
      : blocked ? "今は添付できません。送信できるようになってからもう一度お試しください。"
      : imageWork.current ? "画像の読み込みが終わってからもう一度お試しください。" : null;
    if (reason) setImageError(reason);
    return !reason;
  }, [blocked, closing, sending, sessionId, writesAnswer]);

  const conversationId = card && replyConversationId(card, displayed, brief);
  const noteDraftInput = useCallback(() => {
    if (sessionId && !inbox) noteHumanSent(sessionId, conversationId);
  }, [sessionId, inbox, conversationId]);

  const attachImages = useCallback((files: readonly File[]) => {
    if (!sessionId || currentSession.current !== sessionId || !files.length) return;
    const previous = useComposerStore.getState().dashboardImagesBySession[sessionId] ?? NO_IMAGES;
    try {
      checkReplyImages(files, previous.length);
      noteDraftInput();
      setImages(sessionId, [...previous, ...files]);
      setImageError(null);
    } catch (error) {
      setImageError(errorText(error));
    }
  }, [sessionId, setImages, noteDraftInput]);
  const addFiles = (files: File[]) => {
    if (files.length && canStartAttachment()) attachImages(files);
  };
  // Images belong to the dashboard column; in a tab the draft takes their paths.
  const addImagePaths = (files: File[]) => {
    if (!files.length || !sessionId) return;
    const before = caretOf(inputRef.current);
    void loadAttachments(() => withReplyImages("", files), async paths => {
      await composition.settled();
      const field = currentSession.current === sessionId ? inputRef.current : null;
      const now = document.activeElement === field ? caretOf(field) : null;
      const next = addPathsToDraft(sessionId, paths, true);
      if (next === null) return;
      setImageError(null);
      noteDraftInput();
      if (now) attachedCaret.current = caretAfterAppend(before, now, next);
    });
  };

  const loadAttachments = useCallback(async <T,>(read: () => Promise<T>, accept: (result: T) => void | Promise<void>) => {
    if (!canStartAttachment()) return;
    const revision = attachmentRevision.current;
    let accepted = false;
    imageWork.current = true;
    setReadingImages(true);
    try {
      const result = await read();
      if (revision === attachmentRevision.current) {
        accepted = true;
        await accept(result);
      }
    } catch (error) {
      if (revision === attachmentRevision.current) setImageError(errorText(error));
    } finally {
      if (!accepted && revision !== attachmentRevision.current && currentSession.current === sessionId) {
        setImageError("入力欄の状態が変わったため、添付できませんでした。もう一度お試しください。");
      }
      setReadingImages(false);
      imageWork.current = false;
    }
  }, [canStartAttachment, sessionId]);
  useEffect(() => { if (editorDisabled) setFocused(false); }, [editorDisabled]);
  useEffect(() => () => composition.end(), [composition, sessionId]);
  useLayoutEffect(() => {
    if (!attachedCaret.current) return;
    inputRef.current?.setSelectionRange(...attachedCaret.current);
    attachedCaret.current = null;
  }, [draft, inputRef]);

  const hasCurrentQuestionGuard = () => {
    if (commandKind !== "answer-forward") return true;
    if (!sessionId || !questionGuard || !sameConversation || !liveBinding || route?.kind !== "intervention"
      || !canSendIntervention(brief) || brief.promptEventId !== questionGuard.questionId
      || brief.ptyInputRevision !== questionGuard.revision) return false;
    // A successful monitor refresh can replace the object while saving images.
    const current = useLiveBriefStore.getState().briefsBySession[sessionId];
    return current?.telemetryHealth === "live" && !current.telemetryDetail && current.lastSuccessfulReadAt != null
      && current.ptySessionId === sessionId && sameAnswerConversation(questionGuard, current)
      && current.ptyInstanceId === brief.ptyInstanceId && current.ptyGeneration === brief.ptyGeneration
      && current.operationalState === "needsHuman" && current.promptHash === brief.promptHash
      && current.promptEventId === questionGuard.questionId && current.ptyInputRevision === questionGuard.revision;
  };

  useEffect(() => {
    if (!dragItem || dragItem.kind !== "tab" || dragItem.surface !== "minimap" || !dragPointer || !rootRef.current) {
      setDropOver(false);
      return;
    }
    const rect = rootRef.current.getBoundingClientRect();
    setDropOver(
      dragPointer.x >= rect.left
      && dragPointer.x <= rect.right
      && dragPointer.y >= rect.top
      && dragPointer.y <= rect.bottom,
    );
  }, [dragItem, dragPointer]);

  const closeMenu = useCallback(() => {
    setMenuOpen(false);
    setMentionRange(null);
    setActiveMenuIndex(0);
  }, []);

  const addToken = (token: MentionToken) => {
    if (!sessionId) return;
    addMentionToken(sessionId, token);
    inputRef.current?.focus();
  };

  const selectMenuCandidate = (candidate: MentionMenuCandidate) => {
    if (!sessionId) return;
    const range = mentionRange ?? findMentionQuery(draft, inputRef.current?.selectionStart ?? draft.length);
    if (range) {
      const replacement = removeMentionQuery(draft, range);
      setDraft(sessionId, replacement.text);
      queueMicrotask(() => {
        if (inputRef.current) inputRef.current.setSelectionRange(replacement.cursor, replacement.cursor);
      });
    }
    addToken(mentionTokenFromCandidate(candidate));
    closeMenu();
  };

  const updateBatchDelivery = (batchId: string, member: MentionRecipient, update: Omit<DispatchDelivery, "recipient">) => {
    const key = memberKey(member);
    useReportInboxStore.getState().updateDispatchDelivery(batchId, member.sessionId, { state: update.state, detail: update.detail });
    setBatch((current) => {
      if (!current || current.batchId !== batchId || !current.deliveries[key]) return current;
      return {
        ...current,
        deliveries: { ...current.deliveries, [key]: { recipient: member, ...update } },
      };
    });
  };

  const restoreUnwritten = (id: string, text: string, messageId?: string, recipients: readonly MentionRecipient[] = []) => {
    const current = useComposerStore.getState();
    if (current.draftBySession[id] === undefined && !current.mentionTokensBySession[id]?.length
      && !current.dashboardImagesBySession[id]?.length && !current.questionGuardBySession[id]) {
      // Without @ recipients a column or tab would send the restored text to itself.
      if (!inbox) for (const recipient of recipients) addMentionToken(id, mentionTokenFromRecipient(recipient));
      setDraft(id, text, messageId);
    }
  };

  const sendRecipient = async (batchId: string, recipient: MentionRecipient, text: string, target: DashboardCardModel | undefined,
    retry?: ComposerRetryTarget): Promise<Omit<DispatchDelivery, "recipient">> => {
    if (!target) return { state: "blocked", detail: dashboardStrings.dispatchTargetMissing, targetChanged: true };
    // Refresh the question route after an image save, keeping the original addressee.
    const targetBrief = retry || images.length
      ? useLiveBriefStore.getState().briefsBySession[recipient.sessionId] ?? target.brief : target.brief;
    if (retry && retry.binding !== captureRetryTarget(target, displayed, targetBrief).binding) {
      return { state: "blocked", detail: dashboardStrings.composerRetryRouteChanged, targetChanged: true };
    }
    const detail = currentScreenQuestionBlock(recipient.sessionId);
    if (detail) return { state: "blocked", detail };
    const targetRoute = resolveComposerRoute(targetBrief, !target.neverStarted, target.tab.type === "web", target.attention);
    if (targetRoute.kind === "disabled") {
      return {
        state: "failed",
        detail: targetRoute.reason === "webPane" ? dashboardStrings.composerWebPane : dashboardStrings.composerNotStarted,
      };
    }
    try {
      const answer = targetRoute.kind === "intervention" ? codexImageAnswer(targetBrief, text) : undefined;
      if (targetRoute.kind === "intervention" && !answer) {
        const result = await runIntervention(targetBrief, { type: "replyText", text: joinAnswerImagePaths(text) });
        if (result.type === "confirmed") return { state: "confirmed", detail: interventionResultText(result) };
        // The native writer can have accepted bytes without visible evidence.
        if (result.type === "writtenAwaitingEvidence" || result.type === "writtenUnconfirmed" || result.type === "indeterminatePartial") {
          return { state: "unconfirmed", detail: interventionResultText(result) };
        }
        // A stale question must be consciously re-authored, never retried into a new revision.
        if (result.type === "conflict") return { state: "blocked", detail: interventionResultText(result) };
        return { state: "failed", detail: interventionResultText(result) };
      }
      const outcome = await sendDashboardMessage(target, text,
        (recipient.sessionId === sessionId ? conversationGuard : undefined) ?? observedMessageTarget(target), retry, answer);
      showImageTimeout(recipient.label, outcome);
      reportDelivery(recipient.label, outcome, message => updateBatchDelivery(batchId, recipient, {
        state: message === null ? "confirmed" : "unconfirmed",
        detail: message === null ? dashboardStrings.sendConfirmedOnScreen : message ?? "",
      }));
      if (outcome?.sent === false) {
        if (outcome.restoreDraft || unwrittenTargetChange(outcome)) {
          return { state: "blocked", detail: outcome.message ?? dashboardStrings.composerRetryRouteChanged, restoreDraft: true };
        }
        const written = outcome.textWritten || outcome.enterWritten || outcome.writeMayHaveOccurred;
        return {
          state: written ? "unconfirmed" : "blocked",
          detail: outcome.message ?? dashboardStrings.composerRetryRouteChanged,
        };
      }
      if (outcome?.confirmed === true) return { state: "confirmed", detail: dashboardStrings.sendConfirmedOnScreen };
      return {
        state: "unconfirmed",
        detail: outcome?.checkDelivery ? dashboardStrings.dispatchPending : outcome?.message ?? unconfirmedSendText(outcome?.reason),
      };
    } catch (error) {
      if (error instanceof SocketCommandDeadlineError && error.phase === "after_dispatch") {
        notifyAway(`「${recipient.label}」: ${WINDOW_DELIVERY_UNKNOWN}`);
        return { state: "unconfirmed", detail: WINDOW_DELIVERY_UNKNOWN };
      }
      return { state: "failed", detail: `${dashboardStrings.sendFailedBeforeWrite} (${errorText(error)})` };
    }
  };

  const deliverBatchMembers = async (currentBatch: ComposerDispatchBatch, requested: readonly MentionRecipient[],
    initialTargets?: ReadonlyMap<string, DashboardCardModel>) => {
    const targets = initialTargets ?? cardByMember;
    const resolved = initialTargets ? requested : resolveSealedMentionRecipients(requested, mentionCandidates).recipients;
    const resolvedKeys = new Set(resolved.map(memberKey));
    const results = await Promise.all(requested.map(async (recipient) => {
      const key = memberKey(recipient);
      const target = resolvedKeys.has(key) ? targets.get(key) : undefined;
      if (target) updateBatchDelivery(currentBatch.batchId, recipient, { state: "pending", detail: dashboardStrings.dispatchPending });
      const result = await sendRecipient(currentBatch.batchId, recipient, currentBatch.text, target,
        initialTargets ? undefined : currentBatch.retryTargets.get(key));
      updateBatchDelivery(currentBatch.batchId, recipient, result);
      return result;
    }));
    if (currentBatch.images.length && !results.some(canRetryDelivery)) {
      setBatch(current => current?.batchId === currentBatch.batchId ? { ...current, images: NO_IMAGES } : current);
    }
    return {
      written: results.some(possiblyWritten),
      stopped: results.find(result => result.restoreDraft),
      changed: requested.filter((_, index) => results[index].targetChanged || results[index].restoreDraft),
    };
  };

  const restoreBatch = (id: string, current: ComposerDispatchBatch, recipients: readonly MentionRecipient[], stopped?: ReportDispatchDelivery) => {
    if (!stopped) return restoreUnwritten(id, current.text, undefined, recipients);
    const detail = stopped.detail;
    if (restoreStoppedDraft(id, detail, { text: current.draft, images: current.images, recipients }, sendOwner.current)) {
      if (currentSession.current === id) setNote({ text: detail, error: true, instruction: true });
      else notifyAway(detail);
    }
  };

  const clearSubmittedDraft = (id: string) => {
    const state = useComposerStore.getState();
    const pending = state.pendingBySession[id];
    if (pending?.owner !== sendOwner.current) return;
    if (pending.draftRevision === state.draftRevisionBySession[id]) {
      clearDraft(id);
      // The list of targets belongs to the text that is gone.
      if (currentSession.current === id) closeMenu();
      if (state.commandKindBySession[id] === commandKind) setCommandKind(id, "plain");
      if (state.questionGuardBySession[id] === questionGuard) setQuestionGuard(id, null);
    }
    if (images.length && state.dashboardImagesBySession[id] === images) setImages(id, NO_IMAGES);
    if (storedTokens && state.mentionTokensBySession[id] === storedTokens) clearMentionTokens(id);
  };

  const submitDirect = async (text = draft, clearDraftAfterSend = true, retry?: DashboardOptimisticMessage) => {
    const optimisticMessageId = retry?.id;
    if (!card || !sessionId || !route || route.kind === "disabled") {
      if (sessionId && optimisticMessageId) {
        setDashboardOptimisticMessageState(sessionId, optimisticMessageId, "failed", dashboardStrings.dispatchTargetMissing, "target_changed");
      }
      return;
    }
    const target = captureRetryTarget(card, displayed, brief);
    if (retry && (retry.retryTarget?.binding !== target.binding || route.kind === "intervention")) {
      restoreUnwritten(sessionId, text, retry.id);
      setDashboardOptimisticMessageState(sessionId, retry.id, "failed", dashboardStrings.composerRetryRouteChanged, "target_changed");
      return;
    }
    if (writesAnswer && !retry) {
      const current = useAskQuestionStore.getState().bySession[sessionId]?.screen;
      if (!current || screenContentKey(current) !== screenContentKey(ask!)) return;
      const result = await submitAskQuestionText(sessionId, text, displayed ? { displayed } : undefined);
      // The card says why an answer stopped, and what was written stays here.
      if (clearDraftAfterSend && (result.ok || result.stopReason === "needs_confirmation")) clearSubmittedDraft(sessionId);
      return;
    }
    const detail = currentScreenQuestionBlock(sessionId);
    if (detail) {
      setNote({ text: detail, error: true, inBubble: !!optimisticMessageId });
      if (optimisticMessageId) setDashboardOptimisticMessageState(sessionId, optimisticMessageId, "failed", detail);
      return;
    }
    const answer = route.kind === "intervention" ? codexImageAnswer(brief, text) : undefined;
    if (route.kind === "intervention" && !answer) {
      const result = await runIntervention(brief, { type: "replyText", text: joinAnswerImagePaths(text) });
      if (currentSession.current === sessionId) setNote({ text: interventionResultText(result), error: isInterventionConflict(result) });
      // conflict / busy / 未確認では下書きを消さない (自動再送もしない)。
      if (isInterventionAccepted(result) && clearDraftAfterSend) {
        clearSubmittedDraft(sessionId);
      }
      return;
    }
    // Started here, before the bubble below marks this session as already written to.
    const refusal = beforeSend?.();
    const tabSlashCommand = !answer && tabSessionId !== undefined && isAgentTabSlashCommand(text);
    const messageId = tabSlashCommand || answer ? undefined : optimisticMessageId ?? addDashboardOptimisticMessage(sessionId, text, images, target);
    setNote(null);
    // The visual receipt and cleared editor happen before waiting for the PTY
    // acknowledgement, which is the slow part of this path.
    if (clearDraftAfterSend) {
      if (optimisticMessageId) {
        const current = useComposerStore.getState();
        if (current.restoredMessageBySession[sessionId] === optimisticMessageId && current.draftBySession[sessionId] === text
          && !hasMentions && !images.length && !questionGuard) clearDraft(sessionId, optimisticMessageId);
      } else clearSubmittedDraft(sessionId);
    }
    try {
      const outcome = await refusal
        ?? await sendDashboardMessage(card, text, conversationGuard ?? observedMessageTarget(card, brief), retry?.retryTarget, answer);
      if (outcome?.sent === false) {
        const detail = outcome.message ?? dashboardStrings.composerRetryRouteChanged;
        const changed = unwrittenTargetChange(outcome);
        if ((outcome.restoreDraft || changed) && clearDraftAfterSend) {
          const files = retry ? retry.images : images;
          const original = retry ? (files?.length ? text.split("\n").slice(0, -files.length).join("\n") : text) : draft;
          const notice = `「${card.label}」${detail}`;
          const restored = restoreStoppedDraft(sessionId, notice, {
            text: original, images: files, questionGuard: retry ? undefined : questionGuard, messageId,
          }, sendOwner.current);
          if (messageId) {
            if (changed && restored) setDashboardOptimisticMessageState(sessionId, messageId, "failed", detail, "target_changed");
            else retractStoppedMessage(sessionId, messageId);
          }
          if (restored) {
            if (currentSession.current === sessionId) setNote({ text: detail, error: true, instruction: true, inBubble: changed && !!messageId });
            else notifyAway(notice);
          }
          return;
        }
        const mayHaveWritten = outcome.textWritten || outcome.writeMayHaveOccurred || outcome.enterWritten;
        if (tabSlashCommand && mayHaveWritten) {
          slashCommandSent(text);
          return;
        }
        if (currentSession.current === sessionId) setNote({ text: detail, error: !mayHaveWritten,
          instruction: outcome.reason === "codex_startup_timeout" || outcome.reason === "text_too_long",
          inBubble: !!messageId && !mayHaveWritten });
        // Reuse the non-retryable receipt for possible input, even if Enter was refused.
        if (messageId) setDashboardOptimisticMessageState(sessionId, messageId, mayHaveWritten ? "sent" : "failed", detail,
          mayHaveWritten ? undefined : outcome.reason);
        if (!mayHaveWritten && clearDraftAfterSend) restoreUnwritten(sessionId, text, messageId);
        return;
      }
      const reported = reportDelivery(card.label, outcome, message => {
        if (messageId && message !== undefined) setDashboardOptimisticMessageState(sessionId, messageId, "sent", message);
      });
      if (tabSlashCommand) {
        slashCommandSent(text);
        return;
      }
      const confirmed = outcome?.confirmed === true;
      const reason = outcome?.reason;
      if (!reported && !showImageTimeout(card.label, outcome) && currentSession.current === sessionId) setNote({
        text: confirmed
          ? dashboardStrings.sendConfirmedOnScreen
          : outcome?.message ?? unconfirmedSendText(reason),
        error: false,
      });
      if (messageId) setDashboardOptimisticMessageState(sessionId, messageId, "sent",
        confirmed || outcome?.checkDelivery ? null : outcome?.message ?? unconfirmedSendText(reason));
    } catch (error) {
      if (error instanceof SocketCommandDeadlineError && error.phase === "after_dispatch") {
        if (currentSession.current === sessionId) setNote({ text: WINDOW_DELIVERY_UNKNOWN, error: false, instruction: true });
        else notifyAway(`「${card.label}」: ${WINDOW_DELIVERY_UNKNOWN}`);
        if (messageId) setDashboardOptimisticMessageState(sessionId, messageId, "sent", WINDOW_DELIVERY_UNKNOWN);
        return;
      }
      const detail = `${dashboardStrings.sendFailedBeforeWrite} (${errorText(error)})`;
      if (currentSession.current === sessionId) setNote({ text: detail, error: true, inBubble: !!messageId });
      if (messageId) setDashboardOptimisticMessageState(sessionId, messageId, "failed", detail);
      if (answer && clearDraftAfterSend) {
        restoreStoppedDraft(sessionId, detail, { text: draft, images, questionGuard }, sendOwner.current);
      }
      if (tabSlashCommand && clearDraftAfterSend && !useComposerStore.getState().draftBySession[sessionId]) setDraft(sessionId, text);
    }
  };

  useEffect(() => {
    if (!sessionId || !dashboardRetryRequest) return;
    const current = useComposerStore.getState();
    if (current.pendingBySession[sessionId] || current.dashboardRetryBySession[sessionId] !== dashboardRetryRequest) return;
    consumeDashboardOptimisticRetry(sessionId, dashboardRetryRequest.requestId);
    if (!dashboardRetryMessage) return;
    if (switchPending || closing) {
      setDashboardOptimisticMessageState(sessionId, dashboardRetryMessage.id, "failed", dashboardStrings.composerRetryRouteChanged);
      return;
    }
    if (!setSending(true)) return;
    void submitDirect(dashboardRetryMessage.text, true, dashboardRetryMessage).finally(() => setSending(false));
  }, [consumeDashboardOptimisticRetry, dashboardRetryMessage, dashboardRetryRequest, sessionId, submitDirect, closing, switchPending, setDashboardOptimisticMessageState]);

  const questionBlocksSubmission = (text: string) => {
    if (askBlocksSend) return true;
    if (!questionKey) return false;
    const hint = writesAnswer
      ? answering.current !== questionKey ? "回答するには入力欄を選び直してください" : images.length ? ANSWER_TAKES_NO_FILES : null
      : route?.kind !== "intervention" || !canSendIntervention(brief)
      ? "端末で質問に回答してください"
      : (commandKind !== "answer-forward" && answering.current !== questionKey) || !hasCurrentQuestionGuard()
        ? "回答するには入力欄を選び直してください"
        : !text.trim() && !images.length ? "回答を入力してください" : null;
    if (hint) setNote({ text: hint, error: false, questionHint: true });
    return Boolean(hint);
  };

  const submit = async (typed = draft) => {
    const text = attachedImagesLast(typed);
    if (switchPending || closing || (inbox && !hasMentions) || !sessionId || useComposerStore.getState().pendingBySession[sessionId] || imageWork.current || (!text.trim() && !images.length)) return;
    if (reviewAnswer || unavailableRecipient || (!dashboard && useComposerStore.getState().dashboardImagesBySession[sessionId]?.length)) return;
    if (questionBlocksSubmission(text)) return;
    // Mark the intended recipients before image preparation or a peer-window write can fail.
    if (!hasMentions) noteDraftInput();
    else if (!preview.missing.length) {
      for (const member of preview.recipients) {
        const target = cardByMember.get(memberKey(member));
        if (target) noteHumanSent(member.sessionId, replyConversationId(target, displayed));
      }
    }
    if (!images.length) { setImageError(null); return sendPrepared(text); }
    if (blocked || !hasCurrentQuestionGuard()) {
      if (!blocked) setNote({ text: dashboardStrings.questionGuardConflict, error: true });
      return;
    }
    if (hasMentions && (preview.missing.length || !preview.recipients.length)) {
      setNote({ text: dashboardStrings.dispatchInvalidTargets, error: true });
      return;
    }
    // Freeze the working-all selection before the first asynchronous file read.
    const members = preview.recipients;
    const targets = hasMentions ? members.map(member => cardByMember.get(memberKey(member))!) : [card!];
    const before = snapshotImageTargets(targets);
    const sourceLabel = inbox ? "受信箱" : card!.label;
    const changedTarget = (label: string) => setImageError(`「${label}」の送信先が変わりました。宛先と内容を確認して再度送信してください。`);
    const missing = before.find(target => !target.binding);
    if (missing) return changedTarget(missing.card.label);
    if (!setSending(true)) return;
    imageWork.current = true;
    setImageError(null);
    try {
      let prepared: string;
      try {
        prepared = await withReplyImages(text, images);
      } catch (error) {
        const detail = "画像を送信できませんでした。 " + errorText(error);
        if (currentSession.current === sessionId) setImageError(detail);
        else notifyAway(`「${sourceLabel}」の入力欄から${detail} 文と画像は、その入力欄に残っています。`);
        return;
      }
      // Saving may outlive a change of active tab, draft, recipients or pending question.
      if (currentSession.current !== sessionId) {
        notifyAway(`「${sourceLabel}」の入力欄からの画像つきの送信は取りやめました。文と画像は、その入力欄に残っています。`);
        return;
      }
      const after = snapshotImageTargets(targets);
      const changed = after.find((target, i) => target.binding !== before[i].binding);
      if (changed) return changedTarget(changed.card.label);
      const state = useComposerStore.getState();
      const live = useLiveBriefStore.getState().briefsBySession[sessionId];
      if ((state.draftBySession[sessionId] ?? "") !== draft || state.dashboardImagesBySession[sessionId] !== images
        || state.mentionTokensBySession[sessionId] !== storedTokens || live?.promptEventId !== brief?.promptEventId
        || live?.ptyInputRevision !== brief?.ptyInputRevision || live?.operationalState !== brief?.operationalState) {
        setImageError("送信先か下書きが変わりました。内容を確認してもう一度送信してください。");
        return;
      }
      const savedTargets = new Map(before.map(({ card: target }) => [`${target.tab.id}:${target.tab.sessionId}`, target]));
      await sendPrepared(prepared, { members, savedTargets });
    } finally {
      imageWork.current = false;
      setSending(false);
    }
  };

  const sendPrepared = async (text: string, saved?: {
    members: MentionRecipient[];
    savedTargets: ReadonlyMap<string, DashboardCardModel>;
  }) => {
    if (!sessionId || sending || !text.trim()) return;
    if (!hasCurrentQuestionGuard()) {
      setNote({ text: dashboardStrings.questionGuardConflict, error: true });
      return;
    }
    if (!hasMentions) {
      if (inbox || blocked) return;
      const ordinary = writesAnswer || route?.kind === "paneSendText" && !images.length && !questionActive
        && !questionGuard && commandKind === "plain" && !isAgentTabSlashCommand(text);
      if (!images.length && !setSending(ordinary ? "drafting" : true)) return;
      try {
        await submitDirect(text);
      } finally {
        if (!images.length) setSending(false);
      }
      return;
    }

    const members = saved?.members ?? preview.recipients;
    if (preview.missing.length || !members.length) {
      setNote({ text: dashboardStrings.dispatchInvalidTargets, error: true });
      return;
    }
    const batchId = `mention-batch-${Date.now()}-${nextBatchSequence++}`;
    const deliveries = Object.fromEntries(members.map((recipient) => [memberKey(recipient), {
      recipient,
      state: "pending" as const,
      detail: dashboardStrings.dispatchPending,
    }])) as Record<string, DispatchDelivery>;
    const sealedBatch = sealBatch(createBatch(members.map((recipient) => ({
      logicalSessionId: recipient.logicalSessionId,
      instructionRef: recipient.sessionId,
      label: recipient.label,
    })), { batchId }));
    const initialTargets = saved?.savedTargets ?? cardByMember;
    const currentBatch: ComposerDispatchBatch = {
      batchId,
      sealedBatch,
      commandKind,
      text,
      draft,
      images,
      members,
      retryTargets: new Map(members.map(member => {
        const key = memberKey(member);
        return [key, captureRetryTarget(initialTargets.get(key)!, displayed)];
      })),
      deliveries,
    };
    if (!images.length && !setSending(true)) return;
    useReportInboxStore.getState().registerSealedDispatchBatch({
      batch: sealedBatch,
      commandKind,
      members: members.map((recipient) => ({
        logicalSessionId: recipient.logicalSessionId,
        ptySessionId: recipient.sessionId,
        label: recipient.label,
        delivery: deliveries[memberKey(recipient)],
      })),
    });
    setNote(null);
    setBatch(currentBatch);
    try {
      const { written, changed, stopped } = await deliverBatchMembers(currentBatch, members, initialTargets);
      // Never expand a working-all mention again when recovering only part of the batch.
      if (written || stopped) {
        clearSubmittedDraft(sessionId);
        if (changed.length) restoreBatch(sessionId, currentBatch, written ? changed : members, stopped);
      } else if (currentSession.current === sessionId) {
        setNote({ text: "誰にも送信できませんでした。宛先を確認して再度送信してください。", error: true, instruction: true });
      }
    } finally {
      if (!images.length) setSending(false);
    }
  };

  const submitSuggestion = async (action: NextAction): Promise<void> => {
    if (!card || !sessionId || sending || reviewAnswer || imageInColumn || !route || route.kind === "disabled") return;
    if (!setSending(true)) return;
    setCommandKind(sessionId, "continue");
    setQuestionGuard(sessionId, null);
    try {
      noteDraftInput();
      // Keep the regular draft intact: a confirmed suggestion uses the very
      // same direct/intervention route without overwriting typed work.
      await submitDirect(action.prompt, false);
    } finally {
      setCommandKind(sessionId, "plain");
      setSending(false);
    }
  };

  const retryable = batch && Object.values(batch.deliveries).some(possiblyWritten)
    ? batch.members.filter(member => canRetryDelivery(batch.deliveries[memberKey(member)])) : [];
  const retryUnwritten = async () => {
    if (switchPending || !batch || sending || !retryable.length) return;
    if (!setSending(true)) return;
    try {
      const { changed, stopped } = await deliverBatchMembers(batch, retryable);
      if (sessionId && changed.length) restoreBatch(sessionId, batch, changed, stopped);
    } finally {
      setSending(false);
    }
  };

  // The drag core retains pointer capture on minimap chips. A capture-phase
  // window listener is therefore the composer-only drop receiver; it neither
  // changes drag targets nor consumes the event, so layout D&D remains intact.
  useEffect(() => {
    const receiveMinimapDrop = (event: PointerEvent) => {
      if (!sessionId || useComposerStore.getState().closingSessions.has(sessionId)) return;
      const item = usePaneDragStore.getState().item;
      if (!item || item.surface !== "minimap") return;
      // 束ドラッグ (M1) でも @ を刺せること。選択が1件でも束として飛んでくる。
      const droppedTabIds = item.kind === "tab" ? [item.tabId] : item.kind === "tab-bundle" ? item.tabIds : [];
      if (!droppedTabIds.length) return;
      const root = rootRef.current;
      const target = document.elementFromPoint(event.clientX, event.clientY);
      if (!root || !target || !root.contains(target)) return;
      for (const tabId of droppedTabIds) {
        const candidate = mentionCandidates.find((entry) => entry.kind === "session" && entry.logicalSessionId === tabId);
        if (candidate && candidate.kind === "session") addMentionToken(sessionId, mentionTokenFromCandidate(candidate));
      }
    };
    window.addEventListener("pointerup", receiveMinimapDrop, true);
    return () => window.removeEventListener("pointerup", receiveMinimapDrop, true);
  }, [addMentionToken, mentionCandidates, sessionId]);

  const onInputChange = (value: string, cursor: number, composing = false) => {
    if (!sessionId || closing) return;
    if (note?.questionHint) clearQuestionHint();
    if (value !== draft) noteDraftInput();
    setDraft(sessionId, value);
    if (slashEnabled) {
      if (composing) slashComposing.current = true;
      if (slashComposing.current) return;
      if (updateSlashQuery(value, cursor, true) !== null) {
        closeMenu();
        return;
      }
    }
    const next = findMentionQuery(value, cursor);
    if (!next || answersHere && next.start > 0) {
      closeMenu();
      return;
    }
    setMentionRange({ start: next.start, end: next.end });
    setMenuQuery(next.query);
    setMenuOpen(true);
    setActiveMenuIndex(0);
  };

  const dropTarget = hasMentions
    ? preview.recipients.length === 1 ? preview.recipients[0].sessionId : undefined
    : card?.tab.sessionId;
  useLayoutEffect(() => {
    const node = rootRef.current;
    if (!node || !dashboard || !sessionId) return;
    const drop = (event: Event) => {
      const field = inputRef.current;
      if (!field || isScreenDocked()) return;
      const dockRevision = screenDockRevision();
      const paths = (event as CustomEvent<string[]>).detail;
      const { value, selectionStart, selectionEnd } = field;
      void loadAttachments(async () => {
        const quoted = await droppedReplyPaths(paths, dropTarget);
        if (dockRevision !== screenDockRevision()) return null;
        return quoted ?? droppedReplyImages(paths, images.length);
      }, result => {
        if (result === null || dockRevision !== screenDockRevision()) return;
        if (typeof result !== "string") return attachImages(result);
        if (field !== inputRef.current || value !== field.value || slashComposing.current
          || value !== (useComposerStore.getState().draftBySession[sessionId] ?? "")
          || selectionStart !== field.selectionStart || selectionEnd !== field.selectionEnd) {
          setImageError("入力を確定してからもう一度ドロップしてください。");
          return;
        }
        const before = value.slice(0, selectionStart);
        const after = value.slice(selectionEnd);
        const insertion = (before && !/\s$/.test(before) ? " " : "") + result + (/^\s/.test(after) ? "" : " ");
        const cursor = before.length + insertion.length;
        const next = before + insertion + after;
        noteDraftInput();
        setDraft(sessionId, next);
        closeMenu();
        setImageError(null);
        field.focus();
        queueMicrotask(() => {
          if (inputRef.current === field && currentSession.current === sessionId && field.value === next) field.setSelectionRange(cursor, cursor);
        });
      });
    };
    node.addEventListener(REPLY_IMAGE_DROP, drop);
    return () => node.removeEventListener(REPLY_IMAGE_DROP, drop);
  }, [attachImages, closeMenu, dashboard, dropTarget, images.length, inputRef, loadAttachments, noteDraftInput, sessionId, setDraft]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || slashComposing.current) return;
    if (closing || (switchPending && event.key === "Enter" && !event.shiftKey)) {
      if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); }
      // During a switch, plain Enter may still complete the draft locally.
      if (closing || event.ctrlKey || event.altKey || event.metaKey || (!menuOpen && !slashOpen)) return;
    } else if ((askBlocksSend || questionKey) && event.key === "Enter" && !event.shiftKey) {
      event.stopPropagation();
      // With the list of targets open, Enter chooses from it.
      if (!(menuOpen && menuCandidates.length) && questionBlocksSubmission(draft)) {
        event.preventDefault();
        return;
      }
    }
    if (dashboard && !mac && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      && (event.code === "KeyV" || event.key.toLowerCase() === "v")) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat && event.currentTarget === document.activeElement) {
        void loadAttachments(async () => {
          try { return await clipboardReplyImages(); }
          catch { throw new Error("画像を読み取れませんでした。画像をコピーし、Ctrl+V で貼り付けてください。"); }
        }, attachImages);
      }
      return;
    }
    if (slashOpen) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setSlashIndex(index => (index + delta + slashMatches.length) % slashMatches.length);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashDismissed(true);
        return;
      }
      const candidate = slashMatches[slashIndex] ?? slashMatches[0];
      if (event.key === "Tab") {
        event.preventDefault();
        completeSlashCandidate(candidate);
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        const action = agentTabSlashEnterAction(draft, candidate);
        if (!action.send) completeSlashCandidate(candidate);
        else if (!switchPending) {
          if (sessionId) setDraft(sessionId, action.text);
          setSlashDismissed(true);
          void submit(action.text);
        }
        return;
      }
    }
    if (menuOpen) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (menuCandidates.length) {
          event.preventDefault();
          const delta = event.key === "ArrowDown" ? 1 : -1;
          setActiveMenuIndex((index) => (index + delta + menuCandidates.length) % menuCandidates.length);
        }
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const candidate = menuCandidates[activeMenuIndex];
        if (candidate) {
          event.preventDefault();
          selectMenuCandidate(candidate);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
        return;
      }
    }
    if (event.key === "Backspace" && event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0 && tokens.length && sessionId) {
      event.preventDefault();
      removeMentionToken(sessionId, tokens[tokens.length - 1]);
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    if (!event.repeat) void submit();
  };

  const targetText = hasMentions ? `送信先：@で指定したタブ（${preview.recipients.length} 件）` : card ? `送信先：${card.label}` : inbox ? "@で宛先を選択"
    : missingTargetWithDraft ? dashboardStrings.composerTargetUnknown : undefined;
  const directDashboardTarget = dashboard && !!sessionId && !hasMentions;
  const shownNote = showsSentBubbles && note?.inBubble ? null : note;
  const noteText = disabledNote ?? (inbox && !hasMentions && draft ? "@で宛先を選択" : shownNote?.text) ?? null;
  const noteIsError = disabledNote ? false : Boolean(shownNote?.error);
  const invalidPreview = preview.missing.length > 0 || (hasMentions && preview.recipients.length === 0);
  const localTarget = tabSessionId !== undefined && sessionId === tabSessionId
    && (!hasMentions || !invalidPreview && preview.recipients.length === 1 && preview.recipients[0].sessionId === tabSessionId);
  const agentLabel = card && !hasMentions && card.tab.type !== "web"
    ? TARGET_LABEL[resolveComposerAgentLabelKind(dashboardComposerInput(card, tabAgentKind))]
    : null;
  const modelLabel = agentLabel ? composerModelLabel(card?.telemetry?.model) ?? agentLabel : null;
  // The session takes a moment to notice an answer that was given here.
  const answerAwaited = !hasMentions && !justAnswered
    && (questionActive || card?.seat?.kind === "needs_answer" || commandKind === "answer-forward");
  // A permission has no card to answer on, unless the record itself offers its options.
  const inTerminal = askBlock === dashboardStrings.askQuestionUseTerminal
    || !askBlocksSend && Boolean(sessionId && isInitialQuestionReadFailure(askBySession[sessionId]))
    || !askBlocksSend && card?.attention?.kind === "approval" && !canSendIntervention(brief);
  // Not something a text can answer: the choices, or the way to them, are right above.
  const answeredAbove = Boolean(brief?.pendingInputKind || brief?.pendingPrompt) && !canSendIntervention(brief);
  const placeholder = inbox && !hasMentions ? "@で宛先を選択"
    : writesAnswer && !switchPending ? CONVERSATION_PLACEHOLDER.answer
    : askBlocksSend && !switchPending ? inTerminal ? CONVERSATION_PLACEHOLDER.terminal : CONVERSATION_PLACEHOLDER.card
    : answerAwaited ? inTerminal ? CONVERSATION_PLACEHOLDER.terminal : answeredAbove ? CONVERSATION_PLACEHOLDER.card : CONVERSATION_PLACEHOLDER.answer
    : card?.beforeFirstInstruction ? CONVERSATION_PLACEHOLDER.first : CONVERSATION_PLACEHOLDER.next;
  // With nothing to send, the one button stops the running reply instead.
  const offersStop = canStopReply(seat, card?.attention, brief, questionActive)
    && !draft.trim() && !images.length && !hasMentions && !inbox
    && !blocked && !sending && !switchPending && !readingImages;
  const sendName = !offersStop ? "送信" : stopping ? COMPOSER_STOP.waiting : COMPOSER_STOP.name;
  const stopRunningReply = (button: HTMLButtonElement) => {
    if (!sessionId || !card || !seat) return;
    // The button turns off now; a keyboard user is put back in the field.
    if (document.activeElement === button) inputRef.current?.focus();
    const kind = resolveAgentConversationKind(card.volatileMetadata, card.metadata?.agentKind, tabAgentKind ?? card.tab.agentKind);
    if (!stopReply(sessionId, kind, seat, card.attention?.sessionEpoch)) {
      setNote({ text: COMPOSER_STOP.failed, error: false, instruction: true });
    }
  };
  const retryLabel = dashboardStrings.dispatchRetryFailed(retryable.length,
    retryable.some(member => batch?.deliveries[memberKey(member)]?.state === "blocked"));

  return <div
    ref={rootRef}
    data-livebrief-interactive="true"
    data-composer-pane-drop-target="true"
    data-dashboard-image-drop={dashboard ? "true" : undefined}
    onMouseDown={event => {
      // Blurring the field hides its hint and moves the button before mouseup.
      // Keep portalled viewers and buttons outside this composer independent.
      if (event.button !== 0 || document.activeElement !== inputRef.current) return;
      const button = event.target instanceof Element && event.target.closest("button");
      if (button && event.currentTarget.contains(button)
        && (dashboard || button.matches(".cmux-composer-send, .cmux-dashboard-reply-attach"))) event.preventDefault();
    }}
    onPaste={closing ? event => event.preventDefault() : dashboard ? event => {
      const files = Array.from(event.clipboardData.files ?? []);
      if (!files.length) {
        for (const item of Array.from(event.clipboardData.items ?? [])) {
          if (item.kind !== "file") continue;
          const image = item.getAsFile();
          if (image) files.push(image);
        }
      }
      if (!files.length) return;
      event.preventDefault();
      addFiles(files);
    } : event => {
      const files = pastedFiles(event.clipboardData);
      if (!files.length || !sessionId) return;
      event.preventDefault();
      addImagePaths(files);
    }}
    onDragOver={dashboard ? event => {
      if (event.dataTransfer.types.includes("Files")) event.preventDefault();
    } : undefined}
    onDrop={dashboard ? event => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      event.stopPropagation();
      addFiles(Array.from(event.dataTransfer.files));
    } : undefined}
    data-command-kind={commandKind}
    data-compact={dashboard && !focused && !draft && !images.length && !hasMentions || undefined}
    className={`cmux-dashboard-composer${dropOver ? " is-mention-drop-over" : ""}`}
  >
    {showSuggestions ? <NextActionSuggestions
      sessionId={sessionId}
      displayState={card ? resolveDisplayState(card) : "idle"}
      eventSeq={brief?.eventSeq ?? 0}
      questionActive={questionActive}
      sending={sending || reviewAnswer || imageInColumn}
      onConfirm={submitSuggestion}
    /> : null}
    {tokens.length ? <div className="cmux-dashboard-mention-tokens" aria-label={dashboardStrings.mentionTokensAriaLabel}>
      {!invalidPreview ? <span className="cmux-dashboard-dispatch-preview"><DashboardCount icon={Send} count={preview.recipients.length} label={dashboardStrings.dispatchPreview(preview.recipients.length)} /></span> : null}
      {tokenDescriptions.map(({ token, label, valid, statusLabel, displayState }) => <span key={`${token.kind}:${token.kind === "session" ? token.logicalSessionId : token.labelSnapshot}`} className={`cmux-dashboard-mention-token${valid ? "" : " is-invalid"}`} title={valid ? statusLabel ?? undefined : dashboardStrings.dispatchTargetMissing}>
        <span>@{label}</span>
        {statusLabel ? <small><DashboardStatusMark state={displayState} label={statusLabel} /></small> : null}
        <button type="button" disabled={closing} aria-label={dashboardStrings.removeMention(label)} title={dashboardStrings.removeMention(label)} onClick={() => { if (sessionId) removeMentionToken(sessionId, token); }}>×</button>
      </span>)}
    </div> : null}
    {unavailableRecipient ? <div role="alert" className="cmux-dashboard-composer-note is-error">{unavailableRecipient}</div>
      : hasMentions && invalidPreview ? <div className="cmux-dashboard-dispatch-preview is-error"><DashboardStatusMark state="error" label={dashboardStrings.dispatchInvalidTargets} /></div> : null}
    {images.length ? <LocalImages files={images} disabled={sending || readingImages} remove={index => {
      if (sessionId) setImages(sessionId, images.filter((_, i) => i !== index));
      setImageError(null);
    }} /> : null}
    {stoppedNotice ? <div className="cmux-composer-recovery" role="status">
      <span>{stoppedNotice.disabled ? "送れなかった文があります。入力欄を空にしてから戻してください。" : stoppedNotice.message}</span>
      <button type="button" disabled={stoppedNotice.disabled || readingImages} onClick={stoppedNotice.run}>{stoppedNotice.label}</button>
    </div> : null}
    {imageError ? <div role="alert" className="cmux-dashboard-composer-note is-error">{imageError}</div> : null}
    {readingImages ? <div role="status">画像を読み込んでいます…</div> : null}
    {targetText && !localTarget && !directDashboardTarget ? <div className="cmux-dashboard-composer-target" role={missingTargetWithDraft ? "alert" : undefined} title={targetText}>{targetText}</div> : null}
    <div className={`cmux-dashboard-composer-row cmux-composer-shell cmux-composer-box${focused ? " is-focused" : ""}`}
      data-working={replyRunning || undefined}>
      <textarea
        ref={inputRef}
        rows={1}
        value={draft}
        disabled={editorDisabled}
        readOnly={closing}
        aria-label={inbox ? "受信箱から @ で宛先を選んで入力" : dashboard && card ? `${card.label} に入力` : dashboardStrings.composerAriaLabel}
        aria-description={directDashboardTarget ? targetText : undefined}
        data-dashboard-composer-session={dashboard ? sessionId ?? undefined : undefined}
        placeholder={placeholder}
        onClick={selectAnswer}
        onFocus={event => {
          const tab = tabFocus.current;
          tabFocus.current = null;
          if (tab && !tab.defaultPrevented && tab.target === (event.relatedTarget ?? document.body)) selectAnswer();
          setFocused(true);
        }}
        onBlur={event => {
          // The document keeps its active element during a window switch.
          if (document.activeElement !== event.currentTarget) setFocused(false);
        }}
        onChange={(event) => onInputChange(event.target.value, event.target.selectionStart ?? event.target.value.length, (event.nativeEvent as InputEvent).isComposing)}
        onSelect={slashEnabled ? event => {
          if (!slashComposing.current) updateSlashQuery(event.currentTarget.value, event.currentTarget.selectionStart);
        } : undefined}
        onCompositionStart={() => { slashComposing.current = true; composition.start(); }}
        onCompositionEnd={event => {
          slashComposing.current = false;
          composition.end();
          if (!slashEnabled) return;
          if (pendingSlashCatalog.current !== undefined) {
            setSlashCatalog(pendingSlashCatalog.current);
            pendingSlashCatalog.current = undefined;
          }
          onInputChange(event.currentTarget.value, event.currentTarget.selectionStart);
        }}
        aria-autocomplete={slashEnabled ? "list" : undefined}
        aria-expanded={slashEnabled ? slashOpen : undefined}
        aria-controls={slashOpen ? slashMenuId : undefined}
        aria-activedescendant={slashOpen ? slashMenuId + "-" + (slashMatches[slashIndex] ?? slashMatches[0]).name : undefined}
        onKeyDown={onKeyDown}
        className="cmux-dashboard-composer-input cmux-composer-field"
      />
      <div className="cmux-composer-tools">
        <input type="file" hidden ref={imageInput} accept={replyImageAccept} multiple
          onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            if (dashboard) addFiles(files); else addImagePaths(files);
            event.currentTarget.value = "";
          }} />
        <button type="button" className="cmux-dashboard-reply-attach" aria-label="画像を添付"
          title={dashboard ? `画像を添付（${mac ? "⌘V" : "Ctrl+V / Alt+V"}）。ファイルやフォルダはドロップでパスを挿入` : `画像を添付（${mac ? "⌘V" : "Ctrl+V"}）`}
          disabled={blocked || writesAnswer || sending || readingImages || images.length >= REPLY_IMAGE_LIMIT}
          onClick={() => imageInput.current?.click()}><ImagePlus aria-hidden="true" /></button>
        {modelLabel ? <span className="cmux-composer-badge" title={modelLabel}>{modelLabel}</span> : null}
        <span className={`cmux-composer-hint${focused ? " is-visible" : ""}`}>{COMPOSER_NEWLINE_HINT}</span>
        <button
          type="button"
          disabled={offersStop ? stopping : !canSubmit}
          aria-label={sendName}
          title={sendName}
          className={`cmux-dashboard-composer-send cmux-composer-send${offersStop ? " is-stop" : ""}`}
          onClick={event => { if (offersStop) stopRunningReply(event.currentTarget); else void submit(); }}
        >{!offersStop ? COMPOSER_SEND_LABEL : stopping ? COMPOSER_STOP.waiting : COMPOSER_STOP.label}</button>
      </div>
    </div>
    {slashOpen ? <div ref={slashMenuRef} id={slashMenuId} className="cmux-dashboard-mention-menu agent-tab-slash-menu" role="listbox" aria-label={agentTabStrings.slashMenu}>
      {slashMatches.map((candidate, index) => <button
        key={candidate.name}
        id={slashMenuId + "-" + candidate.name}
        type="button"
        role="option"
        aria-selected={index === (slashIndex < slashMatches.length ? slashIndex : 0)}
        className={index === (slashIndex < slashMatches.length ? slashIndex : 0) ? "is-active" : ""}
        title={"/" + candidate.name + (candidate.argumentHint ? " " + candidate.argumentHint : "") + " — " + candidate.description}
        onPointerDown={event => event.preventDefault()}
        onClick={() => { if (!slashComposing.current) completeSlashCandidate(candidate); }}
      >
        <span className="agent-tab-slash-name">/{candidate.name}</span>
        {candidate.argumentHint ? <small className="agent-tab-slash-hint">{candidate.argumentHint}</small> : null}
        <span className="agent-tab-slash-description">{candidate.description}</span>
      </button>)}
    </div> : null}
    {menuOpen && !closing ? <div className="cmux-dashboard-mention-menu" role="listbox" aria-label={dashboardStrings.mentionMenuAriaLabel}>
      {menuCandidates.length ? menuCandidates.map((candidate, index) => <button
        key={candidate.kind === "working-all" ? candidate.kind : candidate.logicalSessionId}
        type="button"
        role="option"
        aria-selected={index === activeMenuIndex}
        className={index === activeMenuIndex ? "is-active" : ""}
        onPointerDown={(event: ReactPointerEvent<HTMLButtonElement>) => { event.preventDefault(); selectMenuCandidate(candidate); }}
      >
        <span>@{candidate.label}</span>
        <small title={candidate.statusLabel}>{candidate.kind === "working-all" ? null : candidate.workspaceName}<DashboardStatusMark state={candidate.displayState} label={candidate.statusLabel} /></small>
      </button>) : <div className="cmux-dashboard-mention-menu-empty">{dashboardStrings.mentionNoMatches}</div>}
    </div> : null}
    {tokens.length ? <div className="cmux-dashboard-status-templates" aria-label={dashboardStrings.statusTemplatesAriaLabel}>
      <DashboardIconButton icon={MessageSquareReply} label={dashboardStrings.statusTemplateWhat} disabled={!sessionId || sending} onClick={() => { if (sessionId) { setDraft(sessionId, dashboardStrings.statusTemplateWhat); setCommandKind(sessionId, "status-request"); } }} />
      <DashboardIconButton icon={Target} label={dashboardStrings.statusTemplateGoal} disabled={!sessionId || sending} onClick={() => { if (sessionId) { setDraft(sessionId, dashboardStrings.statusTemplateGoal); setCommandKind(sessionId, "status-request"); } }} />
    </div> : null}
    {batch ? <div className="cmux-dashboard-dispatch-results" aria-label={dashboardStrings.dispatchResultsAriaLabel}>
      <div className="cmux-dashboard-dispatch-results-head"><DashboardCount count={batch.members.length} label={dashboardStrings.dispatchResults(batch.members.length)} /><DashboardGlyph icon={Info} label={dashboardStrings.dispatchMode(batch.commandKind)} /></div>
      {batch.members.map((member) => {
        const delivery = batch.deliveries[memberKey(member)];
        const current = mentionCandidates.find((candidate) => candidate.kind === "session" && candidate.logicalSessionId === member.logicalSessionId && candidate.sessionId === member.sessionId);
        const label = [deliveryLabel(delivery.state), delivery.detail].filter(Boolean).join(" — ");
        return <div key={memberKey(member)} className={`cmux-dashboard-dispatch-result is-${delivery.state}`} title={label}>
          <DashboardStatusMark state={delivery.state === "confirmed" ? "sent" : delivery.state === "pending" ? "sending" : delivery.state === "unconfirmed" ? "unknown" : "error"} label={label} />
          <span>@{current && current.kind === "session" ? current.label : member.label}</span>

        </div>;
      })}
      {retryable.length ? <button type="button" aria-label={retryLabel} title={retryLabel} disabled={switchPending || sending} onClick={() => void retryUnwritten()}>再送 {retryable.length}</button> : null}
    </div> : null}
    {reviewAnswer && sessionId ? <div role="alert" className="cmux-dashboard-composer-note is-error cmux-dashboard-optimistic-retry">
      <span>{liveBinding ? "会話が替わりました。宛先と文を確認してください。" : "回答先を確認できません。宛先と文を確認してください。"}</span>
      <button type="button" aria-label="通常の文に戻す" disabled={sending} onClick={() => {
        setQuestionGuard(sessionId, null);
        setCommandKind(sessionId, "plain");
        setNote(null);
        inputRef.current?.focus();
      }}>通常の文に戻す</button>
    </div> : imageInColumn ? <div role="alert" className="cmux-dashboard-composer-note is-error">{DASHBOARD_IMAGE_DRAFT_WARNING}</div>
    : tabSessionId !== undefined || noteText
      ? <div role={noteText ? noteIsError ? "alert" : "status" : undefined} aria-live={noteText ? noteIsError ? "assertive" : "polite" : undefined}
        className={`cmux-dashboard-composer-note${noteIsError ? " is-error" : ""}${(dashboard || showsSentBubbles) && noteText === dashboardStrings.sendConfirmedOnScreen || askBlocksSend && !switchPending && !draft ? " cmux-dashboard-sr-only" : ""}`} title={noteText ?? undefined}>
        {askBlocksSend && !switchPending
          ? inTerminal ? askBlock : "質問カードで回答してください"
          : (note?.questionHint || note?.instruction) && !disabledNote ? noteText
          : noteText ? <DashboardStatusMark state={noteIsError ? "error" : noteText === dashboardStrings.sendConfirmedOnScreen ? "sent" : "unknown"} label={noteText} /> : null}
      </div>
      : null}
  </div>;
}
