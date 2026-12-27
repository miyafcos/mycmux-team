import { flushSync } from "react-dom";
import { create } from "zustand";
import type { ArchiveImage, LiveSessionBrief } from "../lib/livebrief";
import { handoffImagePreviews } from "../lib/attachmentPreviews";
import { matchCodexImageMessage, matchComposerMessage } from "../lib/composerMessageMatch";
import { useLiveBriefStore } from "./liveBriefStore";
import { mentionTokenKey, type MentionToken } from "../lib/mentionModel";

export type ComposerCommandKind = "plain" | "status-request" | "answer-forward" | "continue";
export type DashboardOptimisticMessageState = "sending" | "sent" | "failed";

export interface PaneSendDraft {
  sessionId: string;
  id: string;
  text: string;
  reloadOrigin?: "send";
  /**
   * Set only where this window made the send itself (`beginPaneSend`, in a session
   * this window has not marked unpersisted) or read it back from its own saved
   * value. A send that arrived from another window or tab never carries it.
   */
  savable?: true;
}

interface PaneSend extends PaneSendDraft {
  // Local recovery only. Never include the question in saved or transferred drafts.
  answerGuard?: ComposerQuestionGuard;
  awaitingResult: boolean;
  moved: boolean;
  transfers?: readonly symbol[];
  provisional?: symbol;
}

export interface PaneSendTransfer {
  drafts: () => PaneSendDraft[];
  finish: (committed: boolean) => void;
}

export type PaneSendResult = "sent" | "unconfirmed" | "restore" | "restore-later";

const NO_PANE_SENDS: readonly PaneSend[] = [];

export function isRecoverablePaneSend(draft: PaneSend): boolean {
  return draft.moved && !draft.transfers?.length && draft.provisional === undefined;
}

function updatePaneSends(
  current: ComposerState["paneSendsBySession"],
  sessionIds: readonly string[],
  update: (drafts: readonly PaneSend[]) => readonly PaneSend[],
): ComposerState["paneSendsBySession"] {
  const next = { ...current };
  for (const id of sessionIds) {
    if (!current[id]?.length) continue;
    const drafts = update(current[id]);
    if (drafts.length) next[id] = drafts;
    else delete next[id];
  }
  return next;
}

/** Frozen before the first write. Never retarget a receipt on a later failure. */
export interface ComposerRetryTarget {
  binding: string;
  guard: { expectedAgentKind: string | null; expectedAgentSessionId: string | null };
}

/**
 * A dashboard-only visual receipt. It intentionally lives next to the shared
 * draft rather than the transcript: the transcript is still the source of
 * truth and removes this receipt once it catches up.
 */
export interface DashboardOptimisticMessage {
  id: string;
  retryTarget?: ComposerRetryTarget;
  failureReason?: string;
  images?: readonly File[];
  releasedImageCount?: number;
  text: string;
  createdAt: number;
  state: DashboardOptimisticMessageState;
  error: string | null;
  /** The text of a failed send went back to the reply field, so this bubble is not its only copy. */
  returned?: boolean;
}

// A failed or unacknowledged send can outlive its column. Bound full-size
// receipt previews across sessions, retaining the exact send and retry text.
function appendReceipt(current: Record<string, DashboardOptimisticMessage[]>, session: string, message: DashboardOptimisticMessage) {
  const next = { ...current, [session]: [...(current[session] ?? []), message] };
  if (!message.images?.length) return next;
  let available = 8 - message.images.length;
  const previous = Object.entries(current).flatMap(([id, messages]) =>
    messages.filter(m => m.images?.length).map(m => ({ id, m })));
  for (const { id, m } of previous.reverse().sort((a, b) => b.m.createdAt - a.m.createdAt)) {
    const count = m.images!.length;
    if (count <= available) { available -= count; continue; }
    next[id] = next[id].map(old => old === m ? { ...old, images: undefined, releasedImageCount: count } : old);
  }
  return next;
}

interface DashboardRetryRequest {
  messageId: string;
  requestId: number;
}

let nextDashboardOptimisticMessageId = 1;
let nextDashboardRetryRequestId = 1;

/** A conversation can change without changing its PTY or input revision. */
export interface ComposerQuestionGuard {
  agentKind: string;
  agentSessionId: string;
  questionId: string | null;
  revision: number;
}

export function sameAnswerConversation(guard: ComposerQuestionGuard | undefined, brief: LiveSessionBrief | undefined): boolean {
  return !!guard?.agentKind && !!guard.agentSessionId
    && guard.agentKind === brief?.agentKind && guard.agentSessionId === brief.agentSessionId;
}

export const DASHBOARD_IMAGE_DRAFT_WARNING = "ダッシュボードの列に未送信の画像があります。列から送るか、画像を外してください。";

/**
 * Per-session composer drafts, shared by the pane composer and the dashboard's
 * reply box. Both write to the same pane, so one draft per session is the whole
 * point: text started in one place must not go missing when the other is used.
 *
 * Only the composer text and the sends still awaiting a reply are kept across a
 * renderer reload, and only so that reload can restore them: `reloadDrafts` hands
 * them to the app process's memory (never to disk or WebView storage), scoped to
 * the window, tab and PTY session. The terminal's own input line is never stored, because it can hold
 * text that was never echoed on screen (a password at a prompt). Once a session's
 * line has been moved into the composer, that session is marked in
 * `unpersistedBySession` and nothing of it is stored in this window any more (its
 * stored value is removed); the mark is never lifted while the page lives. A
 * pending send is stored only when it carries `savable`, so sends carried in from
 * another window or tab are not stored.
 */
interface ComposerState {
  /** All editors for a PTY share the interval from final approval to actual close completion. */
  closingByWindow: ReadonlyMap<string, string[]>;
  setWindowClosing: (label: string, ids: string[]) => void;
  closingSessions: ReadonlySet<string>;
  draftBySession: Record<string, string>;
  /** Memory only. Never serialize clipboard images into shared text drafts. */
  dashboardImagesBySession: Record<string, readonly File[]>;
  setDashboardImages: (sessionId: string, files: readonly File[]) => void;
  paneSendsBySession: Record<string, readonly PaneSend[]>;
  /** Sessions whose terminal line was moved into the composer: nothing of them is stored in this window. */
  unpersistedBySession: Record<string, true>;
  markSessionUnpersisted: (sessionId: string) => void;
  beginPaneSend: (sessionId: string, text: string) => PaneSendDraft;
  finishPaneSend: (draft: PaneSendDraft, result: PaneSendResult) => void;
  startPaneSendTransfer: (sessionIds: readonly string[]) => PaneSendTransfer;
  adoptPaneSends: (drafts: readonly PaneSendDraft[], provisional?: symbol) => void;
  stagePaneSends: (drafts: readonly PaneSendDraft[]) => (committed: boolean) => void;
  restoreMovedPaneSends: (sessionId: string) => void;
  /** Drops only the drafts a renderer reload brought back; the composer text is untouched. */
  discardReloadedPaneSends: (sessionId: string) => void;
  /** Structured destination nodes. They are intentionally never serialized into draft text. */
  mentionTokensBySession: Record<string, MentionToken[]>;
  commandKindBySession: Record<string, ComposerCommandKind>;
  questionGuardBySession: Record<string, ComposerQuestionGuard | undefined>;
  // In-memory ownership survives a column remount. Never persist IPC state.
  pendingBySession: Record<string, { owner: symbol; mode: true | "drafting"; draftRevision?: symbol }>;
  draftRevisionBySession: Record<string, symbol>;
  setPendingSend: (id: string, owner: symbol, mode: boolean | "drafting") => boolean;
  dashboardSentAtBySession: Record<string, number>;
  dashboardEchoesBySession: Record<string, readonly string[]>;
  /** Sent files of record rows that carry no image, keyed `sessionId:eventId`. */
  dashboardEchoImages: Record<string, readonly File[]>;
  dashboardOptimisticMessagesBySession: Record<string, DashboardOptimisticMessage[]>;
  dashboardRetryBySession: Record<string, DashboardRetryRequest | undefined>;
  restoredMessageBySession: Record<string, string | undefined>;
  setDraft: (sessionId: string, text: string, restoredMessageId?: string) => void;
  /** `takenFromFieldFor` names the bubble that is about to send the field's text itself. */
  clearDraft: (sessionId: string, takenFromFieldFor?: string) => void;
  addMentionToken: (sessionId: string, token: MentionToken) => void;
  removeMentionToken: (sessionId: string, token: MentionToken) => void;
  clearMentionTokens: (sessionId: string) => void;
  setCommandKind: (sessionId: string, kind: ComposerCommandKind) => void;
  beginAnswer: (sessionId: string, brief: LiveSessionBrief | undefined) => void;
  setQuestionGuard: (sessionId: string, guard: ComposerQuestionGuard | null) => void;
  addDashboardOptimisticMessage: (sessionId: string, text: string, images?: readonly File[], retryTarget?: ComposerRetryTarget) => string;
  setDashboardOptimisticMessageState: (sessionId: string, messageId: string, state: DashboardOptimisticMessageState, error?: string | null, failureReason?: string) => void;
  collapseDashboardOptimisticMessages: (sessionId: string, transcriptMessages: readonly { text: string; occurredAt: number; occurrenceId?: string; images?: readonly ArchiveImage[]; codexImageCount?: number; keepImages?: boolean }[]) => void;
  requestDashboardOptimisticRetry: (sessionId: string, messageId: string) => void;
  consumeDashboardOptimisticRetry: (sessionId: string, requestId: number) => void;
}

// An empty selection is not a draft for the previous conversation. Check
// before the first edit too, since the dashboard can be closed during a switch.
export function isStaleEmptyAnswer(state: ComposerState, sessionId: string): boolean {
  if (state.commandKindBySession[sessionId] !== "answer-forward" || state.draftBySession[sessionId]
    || state.dashboardImagesBySession[sessionId]?.length) return false;
  const brief = useLiveBriefStore.getState().briefsBySession[sessionId];
  return brief?.ptySessionId === sessionId && !!brief.agentKind && !!brief.agentSessionId
    && !sameAnswerConversation(state.questionGuardBySession[sessionId], brief);
}

function withoutAnswer(state: ComposerState, sessionId: string) {
  const questionGuardBySession = { ...state.questionGuardBySession };
  delete questionGuardBySession[sessionId];
  return {
    commandKindBySession: { ...state.commandKindBySession, [sessionId]: "plain" as const },
    questionGuardBySession,
  };
}

// Without an image in the record, the sent files are all there is to show while
// the app runs. Keep the newest 8, as for receipts still on screen.
function keepEchoImages(kept: Record<string, readonly File[]>, key: string, files: readonly File[]) {
  const next = { ...kept, [key]: files };
  let total = Object.values(next).reduce((sum, images) => sum + images.length, 0);
  for (const old of Object.keys(next)) {
    if (total <= 8) break;
    total -= next[old].length;
    delete next[old];
  }
  return next;
}

const outgoingBySession = new Map<string, Set<symbol>>();

export function canRetryDashboardMessage(message: DashboardOptimisticMessage): boolean {
  return message.state === "failed" && message.failureReason !== "target_changed";
}

export function dashboardRetryBusy(state: ComposerState, sessionId: string): boolean {
  return state.closingSessions.has(sessionId) || !!state.pendingBySession[sessionId] || !!state.dashboardRetryBySession[sessionId];
}

const recentReplyInputs = new WeakSet<HTMLTextAreaElement>();

function isRepeatedReplyInput(sessionId: string, text: string): boolean {
  const field = globalThis.document?.activeElement;
  if (!field || !(field instanceof HTMLTextAreaElement) || field.dataset.dashboardComposerSession !== sessionId
    || field.value !== text) return false;
  if (recentReplyInputs.has(field)) return true;
  recentReplyInputs.add(field);
  window.setTimeout(() => recentReplyInputs.delete(field), 0);
  return false;
}

export const useComposerStore = create<ComposerState>((set, get) => ({
  closingByWindow: new Map(),
  setWindowClosing: (label, ids) => set(state => {
    const previous = state.closingByWindow.get(label) ?? [];
    if (previous.length === ids.length && previous.every((id, i) => id === ids[i])) return state;
    const closingByWindow = new Map(state.closingByWindow);
    if (ids.length) closingByWindow.set(label, ids);
    else closingByWindow.delete(label);
    return { closingByWindow, closingSessions: new Set([...closingByWindow.values()].flat()) };
  }),
  closingSessions: new Set(),
  draftBySession: {},
  dashboardImagesBySession: {},
  setDashboardImages: (sessionId, files) => set(state => {
    const dashboardImagesBySession = { ...state.dashboardImagesBySession };
    if (files.length) dashboardImagesBySession[sessionId] = files;
    else delete dashboardImagesBySession[sessionId];
    return { dashboardImagesBySession, ...(isStaleEmptyAnswer(state, sessionId) && withoutAnswer(state, sessionId)) };
  }),
  paneSendsBySession: {},
  unpersistedBySession: {},
  markSessionUnpersisted: (sessionId) => set(state => state.unpersistedBySession[sessionId]
    ? state
    : { unpersistedBySession: { ...state.unpersistedBySession, [sessionId]: true } }),
  beginPaneSend: (sessionId, text) => {
    const draft = { sessionId, id: crypto.randomUUID(), text };
    const transfers = outgoingBySession.get(sessionId);
    const savable = get().unpersistedBySession[sessionId] ? undefined : true;
    set(state => {
      const answerGuard = state.commandKindBySession[sessionId] === "answer-forward" && state.draftBySession[sessionId] === text
        ? state.questionGuardBySession[sessionId] : undefined;
      return {
        ...(answerGuard && withoutAnswer(state, sessionId)),
        paneSendsBySession: {
          ...state.paneSendsBySession,
          [sessionId]: [...(state.paneSendsBySession[sessionId] ?? NO_PANE_SENDS),
            { ...draft, answerGuard, awaitingResult: true, moved: false, transfers: transfers ? [...transfers] : undefined, savable }],
        },
      };
    });
    return draft;
  },
  finishPaneSend: ({ id, sessionId, text }, result) => set(state => {
    const current = state.paneSendsBySession[sessionId]?.find(draft => draft.id === id);
    // The destination owns the draft once the transfer finishes.
    if (!current || current.moved) return state;
    if (result === "restore-later" || (current.transfers?.length && result !== "sent")) {
      return { paneSendsBySession: updatePaneSends(state.paneSendsBySession, [sessionId],
        drafts => drafts.map(draft => draft === current
          ? { ...draft, awaitingResult: false, moved: !!current.transfers?.length } : draft)) };
    }
    const paneSendsBySession = updatePaneSends(state.paneSendsBySession, [sessionId],
      drafts => drafts.filter(draft => draft !== current));
    if (result !== "restore") return { paneSendsBySession };
    const existing = state.draftBySession[sessionId];
    return {
      paneSendsBySession,
      ...(current.answerGuard && {
        commandKindBySession: { ...state.commandKindBySession, [sessionId]: "answer-forward" as const },
        questionGuardBySession: { ...state.questionGuardBySession, [sessionId]: current.answerGuard },
      }),
      draftBySession: { ...state.draftBySession, [sessionId]: existing ? `${text}\n${existing}` : text },
    };
  }),
  startPaneSendTransfer: (sessionIds) => {
    const ids = [...new Set(sessionIds)];
    const transfer = Symbol();
    let finished = false;
    for (const id of ids) {
      const pending = outgoingBySession.get(id) ?? new Set<symbol>();
      pending.add(transfer);
      outgoingBySession.set(id, pending);
    }
    const claimed = (draft: PaneSend) => draft.transfers?.includes(transfer) === true;
    set(state => ({ paneSendsBySession: updatePaneSends(state.paneSendsBySession, ids,
      drafts => drafts.map(draft => draft.provisional === undefined
        ? { ...draft, transfers: [...(draft.transfers ?? []), transfer] } : draft)) }));
    return {
      drafts: () => ids.flatMap(sessionId => (get().paneSendsBySession[sessionId] ?? NO_PANE_SENDS)
        .filter(claimed).map(({ id, text }) => ({ sessionId, id, text }))),
      finish: committed => {
        if (finished) return;
        finished = true;
        for (const id of ids) {
          const pending = outgoingBySession.get(id);
          pending?.delete(transfer);
          if (pending?.size === 0) outgoingBySession.delete(id);
        }
        set(state => ({ paneSendsBySession: updatePaneSends(state.paneSendsBySession, ids, drafts => committed
          ? drafts.filter(draft => !claimed(draft))
          : drafts.map(draft => claimed(draft) ? { ...draft, transfers: draft.transfers!.filter(token => token !== transfer) } : draft)) }));
      },
    };
  },
  adoptPaneSends: (drafts, provisional) => set(state => {
    const paneSendsBySession = { ...state.paneSendsBySession };
    for (const draft of drafts) {
      const prior = paneSendsBySession[draft.sessionId] ?? NO_PANE_SENDS;
      if (prior.some(current => current.id === draft.id)) continue;
      paneSendsBySession[draft.sessionId] = [...prior, { ...draft, awaitingResult: false, moved: true, provisional }];
    }
    return { paneSendsBySession };
  }),
  stagePaneSends: (drafts) => {
    const provisional = Symbol();
    // Whatever another window or tab carried in is not this window's to store.
    get().adoptPaneSends(drafts.map(draft => ({ ...draft, savable: undefined })), provisional);
    const ids = [...new Set(drafts.map(draft => draft.sessionId))];
    return committed => set(state => ({
      paneSendsBySession: updatePaneSends(state.paneSendsBySession, ids, pending => committed
        ? pending.map(draft => draft.provisional === provisional ? { ...draft, provisional: undefined } : draft)
        : pending.filter(draft => draft.provisional !== provisional)),
    }));
  },
  restoreMovedPaneSends: (sessionId) => set(state => {
    const drafts = state.paneSendsBySession[sessionId] ?? NO_PANE_SENDS;
    const moved = drafts.filter(isRecoverablePaneSend);
    if (!moved.length) return state;
    const pending = drafts.filter(draft => !isRecoverablePaneSend(draft));
    const paneSendsBySession = { ...state.paneSendsBySession };
    if (pending.length) paneSendsBySession[sessionId] = pending;
    else delete paneSendsBySession[sessionId];
    const text = moved.map(draft => draft.text);
    const current = state.draftBySession[sessionId];
    if (current) text.push(current);
    return {
      paneSendsBySession,
      draftBySession: { ...state.draftBySession, [sessionId]: text.join("\n") },
      // A send that came from another window may hold a terminal line; as composer
      // text here it would be stored, so this window stops storing the session.
      ...(moved.every(draft => draft.savable === true) || state.unpersistedBySession[sessionId]
        ? {} : { unpersistedBySession: { ...state.unpersistedBySession, [sessionId]: true as const } }),
    };
  }),
  discardReloadedPaneSends: (sessionId) => set(state => {
    const reloaded = (draft: PaneSend) => draft.reloadOrigin !== undefined && isRecoverablePaneSend(draft);
    if (!state.paneSendsBySession[sessionId]?.some(reloaded)) return state;
    return { paneSendsBySession: updatePaneSends(state.paneSendsBySession, [sessionId],
      drafts => drafts.filter(draft => !reloaded(draft))) };
  }),
  mentionTokensBySession: {},
  commandKindBySession: {},
  questionGuardBySession: {},
  dashboardOptimisticMessagesBySession: {},
  pendingBySession: {},
  draftRevisionBySession: {},
  setPendingSend: (id, owner, mode) => {
    const current = get().pendingBySession[id];
    if (mode ? !!current || get().closingSessions.has(id) : current?.owner !== owner) return false;
    set(state => {
      const pendingBySession = { ...state.pendingBySession };
      if (mode) pendingBySession[id] = { owner, mode, draftRevision: state.draftRevisionBySession[id] };
      else delete pendingBySession[id];
      return { pendingBySession };
    });
    return true;
  },
  dashboardSentAtBySession: {},
  dashboardEchoesBySession: {},
  dashboardEchoImages: {},
  dashboardRetryBySession: {},
  restoredMessageBySession: {},
  setDraft: (sessionId, text, restoredMessageId) => {
    const publish = () => set((state) => ({
      ...(isStaleEmptyAnswer(state, sessionId) && withoutAnswer(state, sessionId)),
      draftBySession: { ...state.draftBySession, [sessionId]: text },
      draftRevisionBySession: { ...state.draftRevisionBySession, [sessionId]: Symbol() },
      restoredMessageBySession: state.restoredMessageBySession[sessionId] === restoredMessageId
        ? state.restoredMessageBySession : { ...state.restoredMessageBySession, [sessionId]: restoredMessageId },
      ...(restoredMessageId !== undefined && { dashboardOptimisticMessagesBySession: {
        ...state.dashboardOptimisticMessagesBySession,
        [sessionId]: (state.dashboardOptimisticMessagesBySession[sessionId] ?? []).map(message =>
          message.id === restoredMessageId ? { ...message, returned: true } : message),
      } }),
    }));
    // During a burst, commit the controlled value before the reply menu updates.
    // Otherwise each draft effect leaves another update pending at the next input.
    if (restoredMessageId === undefined && get().draftBySession[sessionId] !== text && isRepeatedReplyInput(sessionId, text)) {
      flushSync(publish);
    } else publish();
  },
  clearDraft: (sessionId, takenFromFieldFor) => set((state) => {
    if (!(sessionId in state.draftBySession)) return state;
    const draftBySession = { ...state.draftBySession };
    const restoredMessageBySession = { ...state.restoredMessageBySession };
    delete draftBySession[sessionId];
    delete restoredMessageBySession[sessionId];
    const draftRevisionBySession = { ...state.draftRevisionBySession };
    delete draftRevisionBySession[sessionId];
    return {
      draftBySession, restoredMessageBySession, draftRevisionBySession,
      ...(takenFromFieldFor !== undefined && { dashboardOptimisticMessagesBySession: {
        ...state.dashboardOptimisticMessagesBySession,
        [sessionId]: (state.dashboardOptimisticMessagesBySession[sessionId] ?? []).map(message =>
          message.id === takenFromFieldFor ? { ...message, returned: undefined } : message),
      } }),
    };
  }),
  addMentionToken: (sessionId, token) => set((state) => {
    const current = state.mentionTokensBySession[sessionId] ?? [];
    if (current.some((item) => mentionTokenKey(item) === mentionTokenKey(token))) return state;
    return { mentionTokensBySession: { ...state.mentionTokensBySession, [sessionId]: [...current, token] } };
  }),
  removeMentionToken: (sessionId, token) => set((state) => {
    const current = state.mentionTokensBySession[sessionId] ?? [];
    const next = current.filter((item) => mentionTokenKey(item) !== mentionTokenKey(token));
    if (next.length === current.length) return state;
    return { mentionTokensBySession: { ...state.mentionTokensBySession, [sessionId]: next } };
  }),
  clearMentionTokens: (sessionId) => set((state) => {
    if (!(sessionId in state.mentionTokensBySession)) return state;
    const mentionTokensBySession = { ...state.mentionTokensBySession };
    delete mentionTokensBySession[sessionId];
    return { mentionTokensBySession };
  }),
  setCommandKind: (sessionId, kind) => set((state) => ({
    commandKindBySession: { ...state.commandKindBySession, [sessionId]: kind },
  })),
  beginAnswer: (sessionId, brief) => set(state => ({
    commandKindBySession: { ...state.commandKindBySession, [sessionId]: "answer-forward" },
    questionGuardBySession: {
      ...state.questionGuardBySession,
      [sessionId]: brief?.ptySessionId === sessionId ? {
        agentKind: brief.agentKind, agentSessionId: brief.agentSessionId,
        questionId: brief.promptEventId, revision: brief.ptyInputRevision,
      } : undefined,
    },
  })),
  setQuestionGuard: (sessionId, guard) => set((state) => {
    const questionGuardBySession = { ...state.questionGuardBySession };
    if (guard) questionGuardBySession[sessionId] = guard;
    else delete questionGuardBySession[sessionId];
    return { questionGuardBySession };
  }),
  addDashboardOptimisticMessage: (sessionId, text, images, retryTarget) => {
    const id = `dashboard-optimistic-${Date.now()}-${nextDashboardOptimisticMessageId++}`;
    const message: DashboardOptimisticMessage = {
      id,
      text,
      retryTarget,
      ...(images?.length ? { images } : {}),
      createdAt: Date.now(),
      state: "sending",
      error: null,
    };
    set((state) => ({
      dashboardSentAtBySession: { ...state.dashboardSentAtBySession, [sessionId]: message.createdAt },
      dashboardOptimisticMessagesBySession: appendReceipt(state.dashboardOptimisticMessagesBySession, sessionId, message),
    }));
    return id;
  },
  setDashboardOptimisticMessageState: (sessionId, messageId, nextState, error = null, failureReason) => set((state) => {
    const current = state.dashboardOptimisticMessagesBySession[sessionId] ?? [];
    const index = current.findIndex((message) => message.id === messageId);
    if (index < 0) return state;
    const dashboardOptimisticMessagesBySession = { ...state.dashboardOptimisticMessagesBySession };
    dashboardOptimisticMessagesBySession[sessionId] = current.map((message) => (
      message.id === messageId ? { ...message, state: nextState, error, failureReason } : message
    ));
    if (nextState === "failed" && state.dashboardSentAtBySession[sessionId] === current[index].createdAt) {
      const dashboardSentAtBySession = { ...state.dashboardSentAtBySession };
      delete dashboardSentAtBySession[sessionId];
      return { dashboardOptimisticMessagesBySession, dashboardSentAtBySession };
    }
    return { dashboardOptimisticMessagesBySession };
  }),
  collapseDashboardOptimisticMessages: (sessionId, transcriptMessages) => set((state) => {
    const current = state.dashboardOptimisticMessagesBySession[sessionId] ?? [];
    if (!current.length) return state;
    // Distinct sends can have identical text. Replaying the same history page
    // must not acknowledge a second send or remove its retry button.
    const used = new Set(state.dashboardEchoesBySession[sessionId]);
    const remaining = [...current];
    let dashboardEchoImages = state.dashboardEchoImages;
    for (const [index, transcript] of transcriptMessages.entries()) {
      const key = transcript.occurrenceId ?? JSON.stringify([transcript.occurredAt, index, transcript.text]);
      if (used.has(key)) continue;
      let match = -1;
      for (const [i, message] of remaining.entries()) {
        const eligible = message.state !== "failed" && transcript.occurredAt >= message.createdAt;
        if (!eligible) continue;
        const kind = transcript.codexImageCount === undefined
          ? matchComposerMessage(message.text, transcript.text)
          : matchCodexImageMessage(message.text, transcript.text, transcript.codexImageCount);
        if (kind === "exact") { match = i; break; }
        if (kind === "rewritten" && match < 0) match = i;
      }
      if (match < 0) continue;
      used.add(key);
      const files = remaining[match].images;
      if (files?.length && transcript.images?.length) handoffImagePreviews(transcript.images, files);
      else if (files?.length && transcript.keepImages) dashboardEchoImages = keepEchoImages(dashboardEchoImages, `${sessionId}:${key}`, files);
      remaining.splice(match, 1);
    }
    if (remaining.length === current.length) return state;
    const dashboardOptimisticMessagesBySession = { ...state.dashboardOptimisticMessagesBySession };
    const dashboardEchoesBySession = { ...state.dashboardEchoesBySession };
    if (remaining.length) dashboardOptimisticMessagesBySession[sessionId] = remaining;
    else delete dashboardOptimisticMessagesBySession[sessionId];
    dashboardEchoesBySession[sessionId] = [...used].slice(-512);
    return { dashboardOptimisticMessagesBySession, dashboardEchoesBySession, dashboardEchoImages };
  }),
  requestDashboardOptimisticRetry: (sessionId, messageId) => set((state) => {
    if (dashboardRetryBusy(state, sessionId)) return state;
    const current = state.dashboardOptimisticMessagesBySession[sessionId] ?? [];
    const message = current.find((item) => item.id === messageId);
    if (!message || !canRetryDashboardMessage(message)) return state;
    const createdAt = Date.now();
    // The reply field can still hold these words; then a refusal again leaves them there.
    const returned = state.draftBySession[sessionId] === message.text ? message.returned : undefined;
    const dashboardOptimisticMessagesBySession = {
      ...state.dashboardOptimisticMessagesBySession,
      [sessionId]: current.map((item) => item.id === messageId ? { ...item, createdAt, state: "sending" as const, error: null, failureReason: undefined, returned } : item),
    };
    return {
      dashboardOptimisticMessagesBySession,
      dashboardSentAtBySession: { ...state.dashboardSentAtBySession, [sessionId]: createdAt },
      dashboardRetryBySession: {
        ...state.dashboardRetryBySession,
        [sessionId]: { messageId, requestId: nextDashboardRetryRequestId++ },
      },
    };
  }),
  consumeDashboardOptimisticRetry: (sessionId, requestId) => set((state) => {
    const current = state.dashboardRetryBySession[sessionId];
    if (!current || current.requestId !== requestId) return state;
    const dashboardRetryBySession = { ...state.dashboardRetryBySession };
    delete dashboardRetryBySession[sessionId];
    return { dashboardRetryBySession };
  }),
}));
