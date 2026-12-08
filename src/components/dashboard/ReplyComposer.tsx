import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from "react";
import { MessageSquareReply, Info, Send, Target } from "lucide-react";
import { DashboardCount, DashboardGlyph, DashboardIconButton, DashboardStatusMark } from "./DashboardUi";

import { handleSocketCommand } from "../layout/socketCommands";
import { useLiveBriefStore } from "../../stores/liveBriefStore";
import { useComposerStore, type ComposerCommandKind } from "../../stores/composerStore";
import { usePaneDragStore } from "../../stores/paneDragStore";
import { useReportInboxStore, type ReportDispatchDelivery } from "../../stores/reportInboxStore";
import { createBatch, sealBatch, type DispatchBatch as SealedDispatchBatch } from "../../lib/dispatchBatch";
import { buildComposerPayload, resolveComposerAgentLabelKind, resolveComposerTarget } from "../../lib/composerSend";
import { COMPOSER_MAX_HEIGHT, COMPOSER_MIN_HEIGHT, COMPOSER_NEWLINE_HINT, COMPOSER_PLACEHOLDER, TARGET_LABEL } from "../composer/composerLook";
import "../composer/composer.css";
import type { DashboardCardModel } from "./dashboardModel";
import { resolveDisplayState } from "./dashboardModel";
import { buildDashboardMentionCandidates } from "./dashboardMentionCandidates";
import {
  describeMentionToken,
  filterMentionCandidates,
  findMentionQuery,
  mentionTokenFromCandidate,
  removeMentionQuery,
  resolveMentionRecipients,
  resolveSealedMentionRecipients,
  type MentionMenuCandidate,
  type MentionRecipient,
  type MentionToken,
} from "../../lib/mentionModel";
import { dashboardStrings } from "./dashboardStrings";
import {
  interventionResultText,
  isInterventionAccepted,
  isInterventionConflict,
  resolveComposerRoute,
  runIntervention,
} from "./interventionRouting";
import { NextActionSuggestions, type NextAction } from "./NextActionSuggestions";
import { useAskQuestionStore } from "../../stores/askQuestionStore";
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
  enterWritten?: boolean;
  writeMayHaveOccurred?: boolean;
}

interface ComposerNote {
  text: string;
  error: boolean;
}

type DeliveryState = ReportDispatchDelivery["state"];
type DispatchDelivery = ReportDispatchDelivery & { recipient: MentionRecipient };

interface ComposerDispatchBatch {
  batchId: string;
  /** Canonical membership/receipt contract; it is sealed before the first write. */
  sealedBatch: SealedDispatchBatch;
  commandKind: ComposerCommandKind;
  text: string;
  /** Membership is sealed at GO. Retry never expands @動いてる全員 again. */
  members: MentionRecipient[];
  deliveries: Record<string, DispatchDelivery>;
}

let nextBatchSequence = 1;
const EMPTY_MENTION_TOKENS: MentionToken[] = [];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function memberKey(member: MentionRecipient): string {
  return `${member.logicalSessionId}:${member.sessionId}`;
}

function deliveryLabel(state: DeliveryState): string {
  if (state === "pending") return dashboardStrings.dispatchPending;
  if (state === "confirmed") return dashboardStrings.dispatchConfirmed;
  if (state === "unconfirmed") return dashboardStrings.dispatchUnconfirmed;
  if (state === "blocked") return dashboardStrings.dispatchBlocked;
  return dashboardStrings.dispatchFailed;
}

function dashboardSendBody(card: DashboardCardModel, text: string): string {
  const commandArgv = card.tab.commandArgv;
  const target = resolveComposerTarget({
    command: commandArgv?.[0] ?? card.tab.lastProcess ?? card.pane.lastProcess ?? "",
    args: commandArgv?.slice(1),
    agentId: card.tab.agentId ?? card.pane.agentId,
    agentKind: card.tab.agentKind ?? card.pane.agentKind,
    launchEnv: card.tab.launchEnv ?? card.pane.launchEnv,
  });
  return buildComposerPayload({ text, target }).body;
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
export function TrialReplyComposer({ draft, readOnly, canSend, sending, label, onChange, onSend }: {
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
  return <form className="trial-conversation__reply" onSubmit={event => {
    event.preventDefault();
    if (!composing.current && !disabled) onSend();
  }}>
    <textarea aria-label="Codex への入力" rows={3} value={draft} readOnly={readOnly}
      onChange={event => onChange(event.target.value)}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composing.current) return;
        if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
          event.preventDefault();
          if (!disabled) onSend();
        }
      }} />
    <button type="submit" disabled={disabled}>{sending ? "確認中…" : label}</button>
  </form>;
}

export function ReplyComposer({ card, inputRef, mentionTargets, questionActive = false, showSuggestions = true, tabSessionId, tabAgentKind, onSlashCommandSent }: {
  card: DashboardCardModel | null;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** Always all workspace cards, never a search-filtered subset. */
  mentionTargets: readonly DashboardCardModel[];
  /** QuestionCard owns active questions, so suggestions never duplicate it. */
  questionActive?: boolean;
  showSuggestions?: boolean;
  /** Only the in-tab composer may omit its own, fully resolved destination. */
  tabSessionId?: string;
  /** The tab's actual agent kind, separate from its payload format. */
  tabAgentKind?: string;
  /** Reuse the tab's terminal-view action after a slash command reaches the writer. */
  onSlashCommandSent?: () => void;
}) {
  const sessionId = card?.tab.sessionId ?? null;
  const brief = useLiveBriefStore((state) => (sessionId ? state.briefsBySession[sessionId] : undefined));
  const draft = useComposerStore((state) => (sessionId ? state.draftBySession[sessionId] ?? "" : ""));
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
  const addDashboardOptimisticMessage = useComposerStore((state) => state.addDashboardOptimisticMessage);
  const setDashboardOptimisticMessageState = useComposerStore((state) => state.setDashboardOptimisticMessageState);
  const consumeDashboardOptimisticRetry = useComposerStore((state) => state.consumeDashboardOptimisticRetry);
  const rootRef = useRef<HTMLDivElement>(null);
  const [sending, setSending] = useState(false);
  const [focused, setFocused] = useState(false);
  const [note, setNote] = useState<ComposerNote | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuQuery, setMenuQuery] = useState("");
  const [mentionRange, setMentionRange] = useState<{ start: number; end: number } | null>(null);
  const [activeMenuIndex, setActiveMenuIndex] = useState(0);
  const [batch, setBatch] = useState<ComposerDispatchBatch | null>(null);
  const dragItem = usePaneDragStore((state) => state.item);
  const dragPointer = usePaneDragStore((state) => state.pointer);
  const [dropOver, setDropOver] = useState(false);
  const slashEnabled = tabSessionId !== undefined && (tabAgentKind ?? card?.tab.agentKind ?? card?.agentKind) === "claude";
  const [slashCatalog, setSlashCatalog] = useState<SkillCatalog | null>(() => slashEnabled ? skillsApi.peek() : null);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashRecent, setSlashRecent] = useState<string[]>(() => slashEnabled ? readAgentTabSlashRecent() : []);
  const slashComposing = useRef(false);
  const pendingSlashCatalog = useRef<SkillCatalog | null | undefined>(undefined);
  const slashCachedCatalog = useRef<Promise<SkillCatalog | null> | null>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const slashMenuId = useId();
  const slashCandidates = useMemo(() => slashEnabled ? buildAgentTabSlashCandidates(slashCatalog) : [], [slashCatalog, slashEnabled]);
  const slashMatches = useMemo(() => slashQuery === null ? [] : filterAgentTabSlashCandidates(slashCandidates, slashQuery, slashRecent),
    [slashCandidates, slashQuery, slashRecent]);
  const slashOpen = slashEnabled && slashQuery !== null && !slashDismissed && !menuOpen && !sending
    && slashMatches.length > 0;

  useEffect(() => {
    if (!slashEnabled) return;
    let live = true;
    setSlashCatalog(skillsApi.peek());
    setSlashRecent(readAgentTabSlashRecent());
    // Keep the initial snapshot read for the lazy slash loader to reuse.
    slashCachedCatalog.current = skillsApi.cached();
    void slashCachedCatalog.current.then(catalog => {
      if (!live) return;
      const next = skillsApi.peek() ?? catalog;
      if (slashComposing.current) pendingSlashCatalog.current = next;
      else setSlashCatalog(next);
    }).catch(() => { /* Built-ins remain available without a catalog. */ });
    return () => { live = false; };
  }, [slashEnabled]);

  useEffect(() => {
    setSlashDismissed(false);
    setSlashIndex(0);
    slashComposing.current = false;
    pendingSlashCatalog.current = undefined;
  }, [sessionId, slashEnabled]);

  useEffect(() => {
    if (slashComposing.current) return;
    setSlashQuery(slashEnabled ? agentTabSlashQuery(draft, inputRef.current?.selectionStart ?? draft.length) : null);
  }, [draft, sessionId, slashEnabled, inputRef]);

  useEffect(() => {
    if (!slashEnabled || slashQuery === null || skillsApi.peek()) return;
    let live = true;
    void loadAgentTabSlashSkills(slashCachedCatalog.current ?? undefined).then(catalog => {
      if (!live || !catalog) return;
      const next = skillsApi.peek() ?? catalog;
      if (slashComposing.current) pendingSlashCatalog.current = next;
      else setSlashCatalog(next);
    });
    return () => { live = false; };
  }, [sessionId, slashEnabled, slashQuery]);

  useLayoutEffect(() => {
    if (slashOpen) slashMenuRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [slashOpen, slashIndex, slashMatches]);

  const updateSlashQuery = (value: string, cursor: number, reopen = false) => {
    const cached = skillsApi.peek();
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
      const candidates = buildAgentTabSlashCandidates(skillsApi.peek() ?? slashCatalog);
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

  useLayoutEffect(fitInput, [draft, sessionId, fitInput]);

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

  // 前のセッションの結果を次のセッションの欄に残さない。
  useEffect(() => {
    setNote(null);
    setBatch(null);
    setMenuOpen(false);
  }, [sessionId]);

  const route = card ? resolveComposerRoute(brief, !card.neverStarted, card.tab.type === "web") : null;
  const hasMentions = tokens.length > 0;
  // A mention batch does not depend on the selected card being sendable.
  const selectedAskActive = Boolean(sessionId && askBySession[sessionId]?.screen);
  const mentionedAskActive = preview.recipients.some((recipient) => Boolean(askBySession[recipient.sessionId]?.screen));
  const askBlocksSend = selectedAskActive || mentionedAskActive;
  const blocked = askBlocksSend || !sessionId || (!hasMentions && (!card || !route || route.kind === "disabled"));
  const disabledNote = askBlocksSend
    ? dashboardStrings.composerBlockedByAskQuestion
    : !hasMentions && route?.kind === "disabled"
      ? route.reason === "webPane" ? dashboardStrings.composerWebPane : dashboardStrings.composerNotStarted
      : null;
  const canSubmit = !blocked && !sending && Boolean(draft.trim());
  useEffect(() => { if (blocked || sending) setFocused(false); }, [blocked, sending]);

  const hasCurrentQuestionGuard = () => commandKind !== "answer-forward" || Boolean(
    questionGuard
    && brief?.promptEventId === questionGuard.questionId
    && brief.ptyInputRevision === questionGuard.revision,
  );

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

  const closeMenu = () => {
    setMenuOpen(false);
    setMentionRange(null);
    setActiveMenuIndex(0);
  };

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
    useReportInboxStore.getState().updateDispatchDelivery(batchId, member.sessionId, update);
    setBatch((current) => {
      if (!current || current.batchId !== batchId || !current.deliveries[key]) return current;
      return {
        ...current,
        deliveries: { ...current.deliveries, [key]: { recipient: member, ...update } },
      };
    });
  };

  const sendRecipient = async (recipient: MentionRecipient, text: string): Promise<Omit<DispatchDelivery, "recipient">> => {
    const target = cardByMember.get(memberKey(recipient));
    if (!target) return { state: "blocked", detail: dashboardStrings.dispatchTargetMissing };
    if (useAskQuestionStore.getState().bySession[recipient.sessionId]?.screen) {
      return { state: "blocked", detail: dashboardStrings.composerBlockedByAskQuestion };
    }
    const targetRoute = resolveComposerRoute(target.brief, !target.neverStarted, target.tab.type === "web");
    if (targetRoute.kind === "disabled") {
      return {
        state: "failed",
        detail: targetRoute.reason === "webPane" ? dashboardStrings.composerWebPane : dashboardStrings.composerNotStarted,
      };
    }
    try {
      if (targetRoute.kind === "intervention") {
        const result = await runIntervention(target.brief, { type: "replyText", text });
        if (result.type === "confirmed") return { state: "confirmed", detail: interventionResultText(result) };
        // The native writer can have accepted bytes without visible evidence.
        if (result.type === "writtenAwaitingEvidence" || result.type === "writtenUnconfirmed" || result.type === "indeterminatePartial") {
          return { state: "unconfirmed", detail: interventionResultText(result) };
        }
        // A stale question must be consciously re-authored, never retried into a new revision.
        if (result.type === "conflict") return { state: "blocked", detail: interventionResultText(result) };
        return { state: "failed", detail: interventionResultText(result) };
      }
      const body = dashboardSendBody(target, text);
      const outcome = await handleSocketCommand("pane.send_text", {
        sessionId: recipient.sessionId,
        text: body,
        enter: true,
      }) as PaneSendTextOutcome | null;
      if (outcome?.sent === false) return {
        state: outcome.textWritten || outcome.writeMayHaveOccurred ? "unconfirmed" : "blocked",
        detail: outcome.message ?? dashboardStrings.composerRetryRouteChanged,
      };
      if (outcome?.confirmed === true) return { state: "confirmed", detail: dashboardStrings.sendConfirmedOnScreen };
      return {
        state: "unconfirmed",
        detail: outcome?.message ?? unconfirmedSendText(outcome?.reason),
      };
    } catch (error) {
      return { state: "failed", detail: `${dashboardStrings.sendFailedBeforeWrite} (${errorText(error)})` };
    }
  };

  const deliverBatchMembers = async (currentBatch: ComposerDispatchBatch, requested: readonly MentionRecipient[]) => {
    const resolution = resolveSealedMentionRecipients(requested, mentionCandidates);
    const resolvedKeys = new Set(resolution.recipients.map(memberKey));
    for (const member of requested) {
      if (!resolvedKeys.has(memberKey(member))) {
        updateBatchDelivery(currentBatch.batchId, member, { state: "blocked", detail: dashboardStrings.dispatchTargetMissing });
      }
    }
    await Promise.all(resolution.recipients.map(async (recipient) => {
      updateBatchDelivery(currentBatch.batchId, recipient, { state: "pending", detail: dashboardStrings.dispatchPending });
      const result = await sendRecipient(recipient, currentBatch.text);
      updateBatchDelivery(currentBatch.batchId, recipient, result);
    }));
  };

  const submitDirect = async (text = draft, clearDraftAfterSend = true, optimisticMessageId?: string) => {
    if (!card || !sessionId || !route || route.kind === "disabled") {
      if (sessionId && optimisticMessageId) setDashboardOptimisticMessageState(sessionId, optimisticMessageId, "failed", dashboardStrings.dispatchTargetMissing);
      return;
    }
    if (useAskQuestionStore.getState().bySession[sessionId]?.screen) {
      const detail = dashboardStrings.composerBlockedByAskQuestion;
      setNote({ text: detail, error: true });
      if (optimisticMessageId) setDashboardOptimisticMessageState(sessionId, optimisticMessageId, "failed", detail);
      return;
    }
    if (route.kind === "intervention") {
      if (optimisticMessageId) {
        setDashboardOptimisticMessageState(sessionId, optimisticMessageId, "failed", dashboardStrings.composerRetryRouteChanged);
        return;
      }
      const result = await runIntervention(brief, { type: "replyText", text });
      setNote({ text: interventionResultText(result), error: isInterventionConflict(result) });
      // conflict / busy / 未確認では下書きを消さない (自動再送もしない)。
      if (isInterventionAccepted(result) && clearDraftAfterSend) {
        clearDraft(sessionId);
        setCommandKind(sessionId, "plain");
        setQuestionGuard(sessionId, null);
      }
      return;
    }
    const tabSlashCommand = tabSessionId !== undefined && isAgentTabSlashCommand(text);
    const messageId = tabSlashCommand ? undefined : optimisticMessageId ?? addDashboardOptimisticMessage(sessionId, text);
    if (tabSlashCommand) setNote(null);
    // The visual receipt and cleared editor happen before waiting for the PTY
    // acknowledgement, which is the slow part of this path.
    if (clearDraftAfterSend) clearDraft(sessionId);
    try {
      const body = dashboardSendBody(card, text);
      const outcome = await handleSocketCommand("pane.send_text", {
        sessionId,
        text: body,
        enter: true,
      }) as PaneSendTextOutcome | null;
      if (outcome?.sent === false) {
        const detail = outcome.message ?? dashboardStrings.composerRetryRouteChanged;
        const mayHaveWritten = outcome.textWritten || outcome.writeMayHaveOccurred || (tabSlashCommand && outcome.enterWritten);
        if (tabSlashCommand && mayHaveWritten) {
          slashCommandSent(text);
          return;
        }
        setNote({ text: detail, error: !mayHaveWritten });
        // Reuse the non-retryable receipt for possible input, even if Enter was refused.
        if (messageId) setDashboardOptimisticMessageState(sessionId, messageId, mayHaveWritten ? "sent" : "failed", detail);
        if (!mayHaveWritten && clearDraftAfterSend && !useComposerStore.getState().draftBySession[sessionId]) setDraft(sessionId, text);
        return;
      }
      if (tabSlashCommand) {
        slashCommandSent(text);
        return;
      }
      const confirmed = outcome?.confirmed === true;
      const reason = outcome?.reason;
      setNote({
        text: confirmed
          ? dashboardStrings.sendConfirmedOnScreen
          : outcome?.message ?? unconfirmedSendText(reason),
        error: false,
      });
      if (messageId) setDashboardOptimisticMessageState(sessionId, messageId, "sent", confirmed ? null : outcome?.message ?? unconfirmedSendText(reason));
    } catch (error) {
      // handleSocketCommand が throw したときは書き込み自体が走っていない。
      const detail = `${dashboardStrings.sendFailedBeforeWrite} (${errorText(error)})`;
      setNote({ text: detail, error: true });
      if (messageId) setDashboardOptimisticMessageState(sessionId, messageId, "failed", detail);
      if (tabSlashCommand && clearDraftAfterSend && !useComposerStore.getState().draftBySession[sessionId]) setDraft(sessionId, text);
    }
  };

  useEffect(() => {
    if (!sessionId || !dashboardRetryRequest) return;
    consumeDashboardOptimisticRetry(sessionId, dashboardRetryRequest.requestId);
    if (!dashboardRetryMessage) return;
    setSending(true);
    void submitDirect(dashboardRetryMessage.text, true, dashboardRetryMessage.id).finally(() => setSending(false));
  }, [consumeDashboardOptimisticRetry, dashboardRetryMessage, dashboardRetryRequest, sessionId, submitDirect]);

  const submit = async (text = draft) => {
    if (!sessionId || sending || !text.trim()) return;
    if (!hasCurrentQuestionGuard()) {
      setNote({ text: dashboardStrings.questionGuardConflict, error: true });
      return;
    }
    if (!hasMentions) {
      if (blocked) return;
      setSending(true);
      try {
        await submitDirect(text);
      } finally {
        setSending(false);
      }
      return;
    }

    const resolution = resolveMentionRecipients(tokens, mentionCandidates);
    if (resolution.missing.length || !resolution.recipients.length) {
      setNote({ text: dashboardStrings.dispatchInvalidTargets, error: true });
      return;
    }
    const members = resolution.recipients;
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
    const currentBatch: ComposerDispatchBatch = {
      batchId,
      sealedBatch,
      commandKind,
      text,
      members,
      deliveries,
    };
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
    setSending(true);
    try {
      await deliverBatchMembers(currentBatch, members);
      // A batch snapshot owns retries. Once one destination was actually attempted,
      // do not leave a second fresh GO path in the editor.
      clearDraft(sessionId);
      clearMentionTokens(sessionId);
      setCommandKind(sessionId, "plain");
      setQuestionGuard(sessionId, null);
    } finally {
      setSending(false);
    }
  };

  const submitSuggestion = async (action: NextAction): Promise<void> => {
    if (!card || !sessionId || sending || !route || route.kind === "disabled") return;
    setSending(true);
    setCommandKind(sessionId, "continue");
    setQuestionGuard(sessionId, null);
    try {
      // Keep the regular draft intact: a confirmed suggestion uses the very
      // same direct/intervention route without overwriting typed work.
      await submitDirect(action.prompt, false);
    } finally {
      setCommandKind(sessionId, "plain");
      setSending(false);
    }
  };

  const retryFailed = async () => {
    if (!batch || sending) return;
    const retryable = batch.members.filter((member) => batch.deliveries[memberKey(member)]?.state === "failed");
    if (!retryable.length) return;
    setSending(true);
    try {
      await deliverBatchMembers(batch, retryable);
    } finally {
      setSending(false);
    }
  };

  // The drag core retains pointer capture on minimap chips. A capture-phase
  // window listener is therefore the composer-only drop receiver; it neither
  // changes drag targets nor consumes the event, so layout D&D remains intact.
  useEffect(() => {
    const receiveMinimapDrop = (event: PointerEvent) => {
      if (!sessionId) return;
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
    if (!sessionId) return;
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
    if (!next) {
      closeMenu();
      return;
    }
    setMentionRange({ start: next.start, end: next.end });
    setMenuQuery(next.query);
    setMenuOpen(true);
    setActiveMenuIndex(0);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || slashEnabled && slashComposing.current) return;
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
        else {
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
    void submit();
  };

  const targetText = hasMentions ? `送信先：@で指定したタブ（${preview.recipients.length} 件）` : card ? `送信先：このタブ（${card.label}）` : dashboardStrings.detailEmpty;
  const noteText = disabledNote ?? note?.text ?? null;
  const noteIsError = disabledNote ? false : Boolean(note?.error);
  const invalidPreview = preview.missing.length > 0 || (hasMentions && preview.recipients.length === 0);
  const localTarget = tabSessionId !== undefined && sessionId === tabSessionId
    && (!hasMentions || !invalidPreview && preview.recipients.length === 1 && preview.recipients[0].sessionId === tabSessionId);
  const agentLabel = card && !hasMentions && card.tab.type !== "web"
    ? TARGET_LABEL[resolveComposerAgentLabelKind({
      command: card.tab.commandArgv?.[0] ?? card.tab.lastProcess ?? card.pane.lastProcess ?? "",
      args: card.tab.commandArgv?.slice(1),
      agentId: card.tab.agentId ?? card.pane.agentId,
      agentKind: tabAgentKind ?? card.tab.agentKind ?? card.pane.agentKind,
      launchEnv: card.tab.launchEnv ?? card.pane.launchEnv,
    })]
    : null;
  const retryCount = batch?.members.filter((member) => batch.deliveries[memberKey(member)]?.state === "failed").length ?? 0;

  return <div
    ref={rootRef}
    data-livebrief-interactive="true"
    data-composer-pane-drop-target="true"
    data-command-kind={commandKind}
    className={`cmux-dashboard-composer${dropOver ? " is-mention-drop-over" : ""}`}
  >
    {showSuggestions ? <NextActionSuggestions
      sessionId={sessionId}
      displayState={card ? resolveDisplayState(card) : "idle"}
      eventSeq={brief?.eventSeq ?? 0}
      questionActive={questionActive}
      sending={sending}
      onConfirm={submitSuggestion}
    /> : null}
    {tokens.length ? <div className="cmux-dashboard-mention-tokens" aria-label={dashboardStrings.mentionTokensAriaLabel}>
      {!invalidPreview ? <span className="cmux-dashboard-dispatch-preview"><DashboardCount icon={Send} count={preview.recipients.length} label={dashboardStrings.dispatchPreview(preview.recipients.length)} /></span> : null}
      {tokenDescriptions.map(({ token, label, valid, statusLabel, displayState }) => <span key={`${token.kind}:${token.kind === "session" ? token.logicalSessionId : token.labelSnapshot}`} className={`cmux-dashboard-mention-token${valid ? "" : " is-invalid"}`} title={valid ? statusLabel ?? undefined : dashboardStrings.dispatchTargetMissing}>
        <span>@{label}</span>
        {statusLabel ? <small><DashboardStatusMark state={displayState} label={statusLabel} /></small> : null}
        <button type="button" aria-label={dashboardStrings.removeMention(label)} title={dashboardStrings.removeMention(label)} onClick={() => { if (sessionId) removeMentionToken(sessionId, token); }}>×</button>
      </span>)}
    </div> : null}
    {hasMentions && invalidPreview ? <div className="cmux-dashboard-dispatch-preview is-error"><DashboardStatusMark state="error" label={dashboardStrings.dispatchInvalidTargets} /></div> : null}
    {!localTarget ? <div className="cmux-dashboard-composer-target" title={targetText}>{targetText}</div> : null}
    <div className={`cmux-dashboard-composer-row cmux-composer-shell${focused ? " is-focused" : ""}`}>
      {agentLabel ? <span className="cmux-composer-badge">{agentLabel}</span> : null}
      <textarea
        ref={inputRef}
        rows={1}
        value={draft}
        disabled={blocked || sending}
        aria-label={dashboardStrings.composerAriaLabel}
        placeholder={COMPOSER_PLACEHOLDER}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(event) => onInputChange(event.target.value, event.target.selectionStart ?? event.target.value.length, (event.nativeEvent as InputEvent).isComposing)}
        onSelect={slashEnabled ? event => {
          if (!slashComposing.current) updateSlashQuery(event.currentTarget.value, event.currentTarget.selectionStart);
        } : undefined}
        onCompositionStart={slashEnabled ? () => { slashComposing.current = true; } : undefined}
        onCompositionEnd={slashEnabled ? event => {
          slashComposing.current = false;
          if (pendingSlashCatalog.current !== undefined) {
            setSlashCatalog(pendingSlashCatalog.current);
            pendingSlashCatalog.current = undefined;
          }
          onInputChange(event.currentTarget.value, event.currentTarget.selectionStart);
        } : undefined}
        aria-autocomplete={slashEnabled ? "list" : undefined}
        aria-expanded={slashEnabled ? slashOpen : undefined}
        aria-controls={slashOpen ? slashMenuId : undefined}
        aria-activedescendant={slashOpen ? slashMenuId + "-" + (slashMatches[slashIndex] ?? slashMatches[0]).name : undefined}
        onKeyDown={onKeyDown}
        className="cmux-dashboard-composer-input cmux-composer-field"
      />
      <button
        type="button"
        disabled={!canSubmit}
        aria-label="送信"
        title="送信"
        className="cmux-dashboard-composer-send cmux-composer-send"
        onClick={() => void submit()}
      >↵</button>
    </div>
    <div className={`cmux-composer-hint${focused ? " is-visible" : ""}`}><span>{COMPOSER_NEWLINE_HINT}</span></div>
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
    {menuOpen ? <div className="cmux-dashboard-mention-menu" role="listbox" aria-label={dashboardStrings.mentionMenuAriaLabel}>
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
        return <div key={memberKey(member)} className={`cmux-dashboard-dispatch-result is-${delivery.state}`} title={`${deliveryLabel(delivery.state)} — ${delivery.detail}`}>
          <DashboardStatusMark state={delivery.state === "confirmed" ? "sent" : delivery.state === "pending" ? "sending" : delivery.state === "unconfirmed" ? "unknown" : "error"} label={`${deliveryLabel(delivery.state)} — ${delivery.detail}`} />
          <span>@{current && current.kind === "session" ? current.label : member.label}</span>

        </div>;
      })}
      {retryCount ? <button type="button" aria-label={dashboardStrings.dispatchRetryFailed(retryCount)} title={dashboardStrings.dispatchRetryFailed(retryCount)} disabled={sending} onClick={() => void retryFailed()}>再送 {retryCount}</button> : null}
    </div> : null}
    {tabSessionId !== undefined || noteText
      ? <div role={noteText ? noteIsError ? "alert" : "status" : undefined} aria-live={noteText ? noteIsError ? "assertive" : "polite" : undefined}
        className={`cmux-dashboard-composer-note${noteIsError ? " is-error" : ""}`} title={noteText ?? undefined}>
        {noteText ? <DashboardStatusMark state={noteIsError ? "error" : noteText === dashboardStrings.sendConfirmedOnScreen ? "sent" : "unknown"} label={noteText} /> : null}
      </div>
      : null}
  </div>;
}
