import { usePeerWindowTabsStore } from "../components/dashboard/peerWindowTabsStore";
import { onParkedDraftsChanged, parkedDraftSessions } from "../components/dashboard/replyImages";
import { hasDirtyArtifactDrafts, onArtifactDraftsChanged } from "../stores/artifactDraftStore";
import { useComposerStore, type PaneSendDraft } from "../stores/composerStore";
import { DASHBOARD_INBOX_COLUMN_ID } from "../stores/dashboardViewStore";
import { useToastStore } from "../stores/toastStore";
import { hasUnsavedTrialInput, useTrialConversationStore } from "../stores/trialConversationStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import type { Workspace } from "../types";
import { loadReloadDrafts, putReloadDraft, putReloadLosses, reloadCurrentWindow, type ReloadLoss } from "./ipc";
import { confirm } from "./appConfirmation";
import { terminalPaneStrings } from "../components/workspace/terminalPaneStrings";
import { getTabDisplayLabel } from "./tabDisplayLabel";
import { launcherDraftTabIds, onLauncherDraftsChanged } from "./launcherDrafts";
import type { MentionToken } from "./mentionModel";
import { windowComposerSessions } from "./tearout/dockDrafts";
import { terminalHealthMonitor } from "./terminalStreamHealth";

const SAVE_INTERVAL_MS = 150;
const RETRY_INTERVAL_MS = 2000;
const MAX_RETRY_ROUNDS = 3;
/** A copy an earlier form of this saver wrote to WebView storage (it is removed, never read). */
const LEGACY_STORAGE_PREFIX = "mycmux:reload-draft:v1:";

interface SavedDraft {
  sessionId: string;
  text: string;
  pending: Omit<PaneSendDraft, "sessionId">[];
  /** Who the text is for. Without them it would go to the tab's own agent instead. */
  mentions?: MentionToken[];
}

function terminalTabs(workspaces: readonly Workspace[]): Map<string, string> {
  const tabs = new Map<string, string>();
  for (const workspace of workspaces) {
    for (const pane of workspace.panes) {
      for (const tab of pane.tabs) {
        if ((!tab.type || tab.type === "terminal") && tab.lifecycle !== "declared" && !tab.ephemeral) {
          tabs.set(tab.sessionId, tab.id);
        }
      }
    }
  }
  return tabs;
}

interface TypedPart {
  start: number;
  text: string;
}

function typedText(parts: TypedPart[] | undefined): string {
  return parts?.map(part => part.text).join("") ?? "";
}

function reloadLosses(tabs: Map<string, string>, imageSessions: Set<string>, columns: string[], typed: Map<string, TypedPart[]>): ReloadLoss[] {
  const composer = useComposerStore.getState();
  const kinds: ReloadLoss[] = [];
  if (hasDirtyArtifactDrafts()) kinds.push("artifact");
  const sessions = [...imageSessions, ...columns];
  if (sessions.some(id => composer.dashboardImagesBySession[id]?.length)) kinds.push("image");
  const written = (id: string) => composer.draftBySession[id] || composer.mentionTokensBySession[id]?.length;
  if (written(DASHBOARD_INBOX_COLUMN_ID)) kinds.push("inbox");
  // A send that failed can be left in its bubble alone, or in the notice that offers it back.
  const failedOnly = (id: string) => composer.dashboardOptimisticMessagesBySession[id]?.some(message =>
    message.state === "failed" && !message.returned && !composer.draftBySession[id]?.includes(message.text));
  if (columns.some(written) || sessions.some(failedOnly) || parkedDraftSessions().some(id => sessions.includes(id))) {
    kinds.push("unsent");
  }
  if (hasUnsavedTrialInput()) kinds.push("trial");
  const menus = launcherDraftTabIds();
  if (menus.size && useWorkspaceListStore.getState().workspaces.some(workspace =>
    workspace.panes.some(pane => pane.tabs.some(tab => tab.type === "launcher" && menus.has(tab.id))))) {
    kinds.push("launcher");
  }
  const terminals = [...tabs.keys()];
  if (terminals.some(id => composer.unpersistedBySession[id] && composer.draftBySession[id]
    && composer.draftBySession[id] !== typedText(typed.get(id)))) kinds.push("terminal");
  if (terminals.some(id => composer.paneSendsBySession[id]?.some(draft =>
    draft.awaitingResult || composer.unpersistedBySession[id] || draft.savable !== true || draft.provisional !== undefined))
    || sessions.some(id => composer.dashboardOptimisticMessagesBySession[id]?.some(message => message.state === "sending"))) {
    kinds.push("sending");
  }
  return kinds;
}

function purgeLegacyStorage(): void {
  try {
    const storage = window.sessionStorage;
    const stale: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const name = storage.key(index);
      if (name?.startsWith(LEGACY_STORAGE_PREFIX)) stale.push(name);
    }
    for (const name of stale) storage.removeItem(name);
  } catch {
    // Storage can be disabled; there is nothing to purge then.
  }
}

function parseSaved(payload: string): Partial<SavedDraft> | null {
  try {
    const saved = JSON.parse(payload) as Partial<SavedDraft> | null;
    return saved && typeof saved === "object" ? saved : null;
  } catch {
    return null;
  }
}

function savedMentions(value: unknown): MentionToken[] {
  return (Array.isArray(value) ? value : []).filter((token): token is MentionToken =>
    typeof token?.labelSnapshot === "string" && (token.kind === "working-all" || (token.kind === "session"
      && typeof token.logicalSessionId === "string" && typeof token.sessionId === "string")));
}

interface PendingWrite {
  payload: string | null;
  seq: number;
  losses?: { document: number; kinds: ReloadLoss[] };
  sending?: Promise<void>;
}

let prepareDrafts: (() => Promise<boolean>) | undefined;
let generation = 0;

export function reloadDraftGeneration(): number {
  return generation;
}

export async function requestWindowReload(): Promise<void> {
  const strings = terminalPaneStrings;
  let result = await reloadCurrentWindow(false).catch(() => "failed");
  if (result === "unsaved") {
    const revision = reloadDraftGeneration();
    if (!await confirm(strings.discardForReload, {
      kind: "warning", title: strings.reloadWindow, okLabel: "読み直す", cancelLabel: "待つ",
    })) return;
    // Consent belongs only to the changes the user was asked about.
    if (revision !== reloadDraftGeneration()) {
      useToastStore.getState().pushToast(strings.reloadChanged, "warning");
      return;
    }
    result = await reloadCurrentWindow(true).catch(() => "failed");
  }
  if (result === "reloaded") return;
  const message = result === "cooldown" ? strings.reloadCooldown
    : result === "layout" ? strings.reloadLayoutFailed : strings.reloadFailed;
  useToastStore.getState().pushToast(message, "warning");
}

export function showRecoveryMessage(message: string): void {
  // Only a recovery without lost work or an uncertain send expires on its own.
  const duration = message === "画面が応答しなくなったため、読み直しました" ? undefined : Infinity;
  useToastStore.getState().pushToast(message, "warning", undefined, undefined, duration);
}

/** A positive answer includes every write through the last observed edit. */
export async function flushReloadDrafts(): Promise<boolean> {
  return prepareDrafts ? prepareDrafts() : false;
}

/**
 * Keeps each terminal tab's unsent composer text and queued sends in the app
 * process's memory (`putReloadDraft`), so a renderer reload can put them back in
 * the same window and tab. The text may hold a secret that was pasted and never
 * sent, so it is never written to disk or to WebView storage.
 *
 * Writes are numbered per page; the highest number for each tab wins. A write that is rejected (the
 * text was too large to keep) is retried a few times. A live page can still save
 * that text, so discarding it requires confirmation.
 */
export function installReloadDraftPersistence(onRecoveryMessage = showRecoveryMessage): () => void {
  purgeLegacyStorage();

  let tabs = new Map<string, string>();
  // Clipboard files outlive closed tabs in the composer store. Only this
  // window's current tabs and its inbox participate in reload preparation.
  let imageSessions = new Set<string>();
  // Reply boxes of tabs that are not saved here, above all the columns for other windows' tabs.
  let columns: string[] = [];
  let restoring = false;
  let disposed = false;
  let loaded = false;
  let nextSeq = Date.now() * 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryRounds = 0;
  let loadConfirmed = false;
  let page: number | undefined;
  let lastLosses: string | undefined;
  const staleTabs = new Set<string>();
  const typed = new Map<string, TypedPart[]>();
  // A moved terminal line can start the timer before the first savable edit.
  const dirty = new Map<string, boolean>();
  const editedBeforeLoad = new Set<string>();
  const removedBeforeLoad = new Set<string>();
  /** Drafts read back from the app process that their tab has not claimed yet. */
  const waiting = new Map<string, (Partial<SavedDraft> & { stale?: boolean }) | null>();
  /** Tabs the app process may hold an entry for: only these need a deletion. */
  const held = new Set<string>();
  // Only the current write can clear a tab or schedule a retry. This also
  // covers old replies arriving after a page-hide or pre-reload flush.
  const outbox = new Map<string, PendingWrite>();

  const send = (tabId: string, write: PendingWrite): Promise<void> => {
    if (write.sending) return write.sending;
    if (write.payload !== null) held.add(tabId);
    const request = write.losses
      ? putReloadLosses(write.losses.document, write.seq, write.losses.kinds)
      : putReloadDraft(tabId, write.seq, write.payload);
    write.sending = request.then(() => {
      if (outbox.get(tabId) !== write) return;
      outbox.delete(tabId);
      if (write.payload === null) held.delete(tabId);
    }).catch(() => {
      if (outbox.get(tabId) === write) scheduleRetry();
    }).finally(() => { write.sending = undefined; });
    return write.sending;
  };

  function scheduleRetry(): void {
    if (disposed || retryTimer !== undefined || retryRounds >= MAX_RETRY_ROUNDS) return;
    retryRounds += 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      for (const [tabId, write] of outbox) void send(tabId, write);
    }, RETRY_INTERVAL_MS);
  }

  const queue = (tabId: string, payload: string | null, losses?: PendingWrite["losses"]): void => {
    if (!losses && payload === null && !held.has(tabId)) {
      outbox.delete(tabId);
      return;
    }
    const write: PendingWrite = { payload, seq: nextSeq++, losses };
    outbox.set(tabId, write);
    retryRounds = 0;
    if (loaded) void send(tabId, write);
  };

  const publishLosses = (): void => {
    if (disposed || page === undefined) return;
    const kinds = reloadLosses(tabs, imageSessions, columns, typed);
    const key = kinds.join(",");
    if (lastLosses === key) return;
    if (lastLosses !== undefined) generation += 1;
    lastLosses = key;
    // The empty key is reserved for the page snapshot, never a tab's draft.
    queue("", null, { document: page, kinds });
  };

  const persist = (sessionId: string): void => {
    dirty.delete(sessionId);
    const tabId = tabs.get(sessionId);
    if (!tabId) return;
    const composer = useComposerStore.getState();
    const moved = composer.unpersistedBySession[sessionId];
    const text = moved ? typedText(typed.get(sessionId)) : composer.draftBySession[sessionId] ?? "";
    const pending = moved ? [] : (composer.paneSendsBySession[sessionId] ?? [])
      .filter(draft => draft.provisional === undefined && draft.savable === true)
      .map(({ id, text, reloadOrigin }) => ({ id, text, reloadOrigin }));
    const chosen = composer.mentionTokensBySession[sessionId];
    const mentions = chosen?.length ? chosen : undefined;
    if (text || pending.length || mentions) {
      queue(tabId, JSON.stringify({ sessionId, text, pending, mentions } satisfies SavedDraft));
    } else {
      queue(tabId, null);
    }
  };

  const flush = (): void => {
    clearTimeout(timer);
    timer = undefined;
    for (const sessionId of dirty.keys()) persist(sessionId);
  };

  const schedule = (sessionId: string, savable: boolean): void => {
    const tabId = tabs.get(sessionId);
    if (!tabId || dirty.get(sessionId)) return;
    dirty.set(sessionId, savable);
    if (savable) {
      // A late delete receipt must not suppress clearing this edit before its first save.
      if (outbox.get(tabId)?.payload === null) outbox.delete(tabId);
      held.add(tabId);
      void putReloadDraft(tabId, nextSeq++, null, true).catch(() => {});
    }
    timer ??= setTimeout(flush, SAVE_INTERVAL_MS);
  };

  const restore = (sessionId: string, tabId: string): void => {
    const saved = waiting.get(tabId);
    waiting.delete(tabId);
    if (saved === null && !editedBeforeLoad.has(sessionId)) staleTabs.add(tabId);
    if (saved) {
      if (saved.sessionId !== sessionId) {
        persist(sessionId);
        return;
      }
      const composer = useComposerStore.getState();
      if (!editedBeforeLoad.has(sessionId) && !composer.draftBySession[sessionId]) {
        const text = typeof saved.text === "string" ? saved.text : "";
        const mentions = savedMentions(saved.mentions);
        for (const token of mentions) composer.addMentionToken(sessionId, token);
        if (text) composer.setDraft(sessionId, text);
        if (saved.stale && (text || mentions.length)) staleTabs.add(tabId);
      }
      const pending: PaneSendDraft[] = [];
      if (Array.isArray(saved.pending)) {
        for (const draft of saved.pending) {
          // An earlier form of this saver also stored the terminal line (`inputLine`
          // and a pending entry marked "input"). It is never stored now, so an old
          // value is read without it rather than putting that line back.
          if (typeof draft?.id === "string" && typeof draft.text === "string" && draft.text
            && (draft as { reloadOrigin?: unknown }).reloadOrigin !== "input") {
            pending.push({ sessionId, id: draft.id, text: draft.text, reloadOrigin: "send", savable: true });
          }
        }
      }
      if (pending.length) {
        composer.adoptPaneSends(pending);
        if (saved.stale) staleTabs.add(tabId);
      }
    }
    // What was read back (or typed before it arrived) is kept again, so a second
    // rebuild finds it; with nothing to keep, an old entry is deleted.
    persist(sessionId);
  };

  const restoreWhere = (isNew: (sessionId: string, tabId: string) => boolean): void => {
    restoring = true;
    try {
      for (const [sessionId, tabId] of tabs) {
        if (isNew(sessionId, tabId)) restore(sessionId, tabId);
      }
    } finally {
      restoring = false;
    }
  };

  const showStaleTabs = (): void => {
    if (!staleTabs.size) return;
    const { workspaces, activeWorkspaceId } = useWorkspaceListStore.getState();
    const workspace = workspaces.find(item => item.id === activeWorkspaceId);
    const names: string[] = [];
    for (const pane of workspace?.panes ?? []) {
      const tab = pane.tabs.find(item => item.id === pane.activeTabId);
      if (tab && staleTabs.delete(tab.id)) names.push("「" + getTabDisplayLabel(tab) + "」");
    }
    if (names.length) showRecoveryMessage(names.join("、") + "で最後に打った分は戻せませんでした");
  };

  const findColumns = (): void => {
    columns = windowComposerSessions().filter(id => id !== DASHBOARD_INBOX_COLUMN_ID && !tabs.has(id));
  };

  const syncTabs = (workspaces: readonly Workspace[]): void => {
    const previous = tabs;
    tabs = terminalTabs(workspaces);
    const current = new Set([DASHBOARD_INBOX_COLUMN_ID]);
    for (const workspace of workspaces) for (const pane of workspace.panes) {
      for (const tab of pane.tabs) current.add(tab.sessionId);
    }
    const images = useComposerStore.getState().dashboardImagesBySession;
    if (Object.keys(images).some(id => current.has(id) !== imageSessions.has(id))) generation += 1;
    imageSessions = current;
    findColumns();
    for (const [sessionId, tabId] of previous) {
      if (tabs.get(sessionId) === tabId) continue;
      generation += 1;
      if (!loadConfirmed) removedBeforeLoad.add(tabId);
      dirty.delete(sessionId);
      typed.delete(sessionId);
      staleTabs.delete(tabId);
      waiting.delete(tabId);
      queue(tabId, null);
    }
    for (const [sessionId, tabId] of tabs) {
      if (previous.get(sessionId) !== tabId) generation += 1;
      removedBeforeLoad.delete(tabId);
    }
    // Before the drafts have arrived `onLoaded` restores every tab present then.
    if (loaded) restoreWhere((sessionId, tabId) => previous.get(sessionId) !== tabId);
    publishLosses();
  };

  syncTabs(useWorkspaceListStore.getState().workspaces);
  const stopLayout = useWorkspaceListStore.subscribe((state, previous) => {
    if (state.workspaces !== previous.workspaces) syncTabs(state.workspaces);
    showStaleTabs();
  });
  const stopPeers = usePeerWindowTabsStore.subscribe((state, previous) => {
    if (state.index === previous.index) return;
    findColumns();
    publishLosses();
  });
  const stopParked = onParkedDraftsChanged(publishLosses);
  const stopArtifacts = onArtifactDraftsChanged(publishLosses);
  const stopMenus = onLauncherDraftsChanged(() => {
    generation += 1;
    publishLosses();
  });
  let trialInput = hasUnsavedTrialInput();
  const stopTrial = useTrialConversationStore.subscribe((state, previous) => {
    if (state.entries === previous.entries && state.tabs === previous.tabs) return;
    const atRisk = hasUnsavedTrialInput(state);
    if (trialInput === atRisk) return;
    trialInput = atRisk;
    publishLosses();
  });
  // Another terminal line can arrive while the session is already marked.
  // Only a real editor change, observed before React updates the store, can
  // extend the safe suffix. Never infer it from a programmatic append.
  const onInput = (event: Event): void => {
    const field = event.target;
    if (!(field instanceof HTMLTextAreaElement)) return;
    const id = field.closest<HTMLElement>("[data-composer-session]")?.dataset.composerSession
      ?? field.dataset.dashboardComposerSession;
    const state = useComposerStore.getState();
    if (!id || !tabs.has(id) || !state.unpersistedBySession[id]) return;
    if (event instanceof InputEvent && event.inputType.startsWith("history")) return;
    const before = state.draftBySession[id] ?? "";
    const parts = typed.get(id) ?? [];
    const last = parts.length ? parts[parts.length - 1] : undefined;
    const start = last && last.start + last.text.length === before.length ? last.start : before.length;
    const value = field.value;
    // Pasting a matching prefix before the terminal line must not make the
    // original line look like text appended at the end of the editor.
    const afterCaret = value.slice(field.selectionEnd);
    const inSuffix = field.selectionEnd >= start && before.length - afterCaret.length >= start
      && before.endsWith(afterCaret);
    if (!value) typed.delete(id);
    else if (value === typedText(parts) || (event instanceof InputEvent && event.data === value)) {
      typed.set(id, [{ start: 0, text: value }]);
    } else if (inSuffix && value.startsWith(before.slice(0, start))) {
      if (last?.start === start) parts.pop();
      if (value.length > start) parts.push({ start, text: value.slice(start) });
      typed.set(id, parts);
    } else if (last && value.endsWith(last.text)) {
      typed.set(id, [{ start: value.length - last.text.length, text: last.text }]);
    }
  };
  window.addEventListener("input", onInput, true);
  const stopComposer = useComposerStore.subscribe((state, previous) => {
    if (restoring) return;
    if (state.draftBySession !== previous.draftBySession
      || state.mentionTokensBySession !== previous.mentionTokensBySession
      || state.dashboardImagesBySession !== previous.dashboardImagesBySession
      || state.dashboardOptimisticMessagesBySession !== previous.dashboardOptimisticMessagesBySession
      || state.paneSendsBySession !== previous.paneSendsBySession
      || state.unpersistedBySession !== previous.unpersistedBySession) publishLosses();
    if ([DASHBOARD_INBOX_COLUMN_ID, ...columns].some(id => state.draftBySession[id] !== previous.draftBySession[id]
        || state.mentionTokensBySession[id] !== previous.mentionTokensBySession[id])
      || (state.dashboardImagesBySession !== previous.dashboardImagesBySession
        && [...imageSessions, ...columns].some(id => state.dashboardImagesBySession[id] !== previous.dashboardImagesBySession[id]))) {
      generation += 1;
    }
    if (state.draftBySession === previous.draftBySession
      && state.mentionTokensBySession === previous.mentionTokensBySession
      && state.paneSendsBySession === previous.paneSendsBySession
      && state.unpersistedBySession === previous.unpersistedBySession) return;
    for (const sessionId of tabs.keys()) {
      const text = state.draftBySession[sessionId];
      const oldText = previous.draftBySession[sessionId];
      const parts = typed.get(sessionId);
      if (parts && text !== oldText) {
        const kept = parts.filter(part => text?.startsWith(part.text, part.start));
        if (kept.length) typed.set(sessionId, kept);
        else typed.delete(sessionId);
      }
      if (!loadConfirmed && text !== oldText) editedBeforeLoad.add(sessionId);
      if (state.unpersistedBySession[sessionId] !== previous.unpersistedBySession[sessionId]
        || state.mentionTokensBySession[sessionId] !== previous.mentionTokensBySession[sessionId]
        || state.paneSendsBySession[sessionId] !== previous.paneSendsBySession[sessionId] || (oldText && !text)) {
        generation += 1;
        persist(sessionId);
      } else if (text !== oldText) {
        generation += 1;
        schedule(sessionId, !!text && (!state.unpersistedBySession[sessionId] || typed.has(sessionId)));
      }
    }
  });

  const onLoaded = (): void => {
    if (disposed) return;
    loaded = true;
    if (loadConfirmed) {
      for (const tabId of removedBeforeLoad) {
        waiting.delete(tabId);
        queue(tabId, null);
      }
      removedBeforeLoad.clear();
    }
    restoreWhere(() => true);
    publishLosses();
    showStaleTabs();
    if (loadConfirmed) editedBeforeLoad.clear();
    for (const [tabId, write] of outbox) void send(tabId, write);
  };
  // A discarded startup effect must not consume the next page's one-time notice.
  const readDrafts = () => Promise.resolve().then(() => disposed ? undefined : loadReloadDrafts()).then(result => {
    if (disposed || !result) return;
    loadConfirmed = Number.isSafeInteger(result?.nextSeq) && Array.isArray(result?.entries);
    if (loadConfirmed) {
      nextSeq = Math.max(nextSeq, result.nextSeq + 1);
      if (Number.isSafeInteger(result.document)) page = result.document;
      if (result.recoveryMessage) onRecoveryMessage(result.recoveryMessage);
      if (result.reconnectPause) terminalHealthMonitor.notifyPause(result.reconnectPause);
    }
    for (const entry of Array.isArray(result?.entries) ? result.entries : []) {
      if (typeof entry?.tabId !== "string") continue;
      if (entry.stale && entry.payload === null) {
        waiting.set(entry.tabId, null);
        continue;
      }
      if (typeof entry.payload !== "string") continue;
      held.add(entry.tabId);
      const saved = parseSaved(entry.payload);
      if (saved) waiting.set(entry.tabId, { ...saved, stale: entry.stale });
    }
  }).catch(() => {
    // Nothing could be read back; the page still keeps its own drafts from now on.
  }).finally(onLoaded);
  const initialLoad = readDrafts();

  const prepare = async (): Promise<boolean> => {
    await initialLoad;
    if (!loadConfirmed && !disposed) await readDrafts();
    while (!disposed) {
      const latest = generation;
      flush();
      await Promise.all(Array.from(outbox, ([tabId, write]) => send(tabId, write)));
      if (latest !== generation) continue;
      return !disposed && outbox.size === 0 && loadConfirmed && !reloadLosses(tabs, imageSessions, columns, typed).length;
    }
    return false;
  };
  prepareDrafts = prepare;

  window.addEventListener("pagehide", flush);
  return () => {
    if (prepareDrafts === prepare) prepareDrafts = undefined;
    disposed = true;
    window.removeEventListener("pagehide", flush);
    window.removeEventListener("input", onInput, true);
    clearTimeout(timer);
    clearTimeout(retryTimer);
    stopComposer();
    stopPeers();
    stopParked();
    stopArtifacts();
    stopMenus();
    stopTrial();
    stopLayout();
    flush();
  };
}
