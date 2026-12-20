import { useComposerStore, type PaneSendDraft } from "../stores/composerStore";
import { DASHBOARD_INBOX_COLUMN_ID } from "../stores/dashboardViewStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import type { Workspace } from "../types";
import { loadReloadDrafts, putReloadDraft } from "./ipc";

const SAVE_INTERVAL_MS = 150;
const RETRY_INTERVAL_MS = 2000;
const MAX_RETRY_ROUNDS = 3;
/** A copy an earlier form of this saver wrote to WebView storage (it is removed, never read). */
const LEGACY_STORAGE_PREFIX = "mycmux:reload-draft:v1:";

interface SavedDraft {
  sessionId: string;
  text: string;
  pending: Omit<PaneSendDraft, "sessionId">[];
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

interface PendingWrite {
  payload: string | null;
  seq: number;
  sending?: Promise<void>;
}

let prepareDrafts: (() => Promise<boolean>) | undefined;
let generation = 0;

export function reloadDraftGeneration(): number {
  return generation;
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
 * text was too large to keep) is retried a few times, and the app process stops
 * rebuilding this window by itself while the newest text of a tab is not kept.
 */
export function installReloadDraftPersistence(): () => void {
  purgeLegacyStorage();

  let tabs = new Map<string, string>();
  // Clipboard files outlive closed tabs in the composer store. Only this
  // window's current tabs and its inbox participate in reload preparation.
  let imageSessions = new Set<string>();
  let restoring = false;
  let disposed = false;
  let loaded = false;
  let nextSeq = Date.now() * 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryRounds = 0;
  let loadConfirmed = false;
  const dirty = new Set<string>();
  const editedBeforeLoad = new Set<string>();
  const removedBeforeLoad = new Set<string>();
  /** Drafts read back from the app process that their tab has not claimed yet. */
  const waiting = new Map<string, Partial<SavedDraft>>();
  /** Tabs the app process may hold an entry for: only these need a deletion. */
  const held = new Set<string>();
  // Only the current write can clear a tab or schedule a retry. This also
  // covers old replies arriving after a page-hide or pre-reload flush.
  const outbox = new Map<string, PendingWrite>();

  const send = (tabId: string, write: PendingWrite): Promise<void> => {
    if (write.sending) return write.sending;
    if (write.payload !== null) held.add(tabId);
    write.sending = putReloadDraft(tabId, write.seq, write.payload).then(() => {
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

  const queue = (tabId: string, payload: string | null): void => {
    if (payload === null && !held.has(tabId)) {
      outbox.delete(tabId);
      return;
    }
    const write: PendingWrite = { payload, seq: nextSeq++ };
    outbox.set(tabId, write);
    retryRounds = 0;
    if (loaded) void send(tabId, write);
  };

  const persist = (sessionId: string): void => {
    dirty.delete(sessionId);
    const tabId = tabs.get(sessionId);
    if (!tabId) return;
    const composer = useComposerStore.getState();
    const text = composer.draftBySession[sessionId] ?? "";
    const pending = (composer.paneSendsBySession[sessionId] ?? [])
      .filter(draft => draft.provisional === undefined && draft.savable === true)
      .map(({ id, text, reloadOrigin }) => ({ id, text, reloadOrigin }));
    if (composer.unpersistedBySession[sessionId]) {
      // The terminal line was moved into this session's composer: keep nothing.
      queue(tabId, null);
    } else if (text || pending.length) {
      queue(tabId, JSON.stringify({ sessionId, text, pending } satisfies SavedDraft));
    } else {
      queue(tabId, null);
    }
  };

  const flush = (): void => {
    clearTimeout(timer);
    timer = undefined;
    for (const sessionId of dirty) persist(sessionId);
  };

  const schedule = (sessionId: string): void => {
    dirty.add(sessionId);
    timer ??= setTimeout(flush, SAVE_INTERVAL_MS);
  };

  const restore = (sessionId: string, tabId: string): void => {
    const saved = waiting.get(tabId);
    waiting.delete(tabId);
    if (saved) {
      if (saved.sessionId !== sessionId) {
        persist(sessionId);
        return;
      }
      const composer = useComposerStore.getState();
      if (!editedBeforeLoad.has(sessionId) && typeof saved.text === "string" && saved.text && !composer.draftBySession[sessionId]) {
        composer.setDraft(sessionId, saved.text);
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
      if (pending.length) composer.adoptPaneSends(pending);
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
    for (const [sessionId, tabId] of previous) {
      if (tabs.get(sessionId) === tabId) continue;
      generation += 1;
      if (!loadConfirmed) removedBeforeLoad.add(tabId);
      dirty.delete(sessionId);
      waiting.delete(tabId);
      queue(tabId, null);
    }
    for (const [sessionId, tabId] of tabs) {
      if (previous.get(sessionId) !== tabId) generation += 1;
      removedBeforeLoad.delete(tabId);
    }
    // Before the drafts have arrived `onLoaded` restores every tab present then.
    if (loaded) restoreWhere((sessionId, tabId) => previous.get(sessionId) !== tabId);
  };

  syncTabs(useWorkspaceListStore.getState().workspaces);
  const stopLayout = useWorkspaceListStore.subscribe((state, previous) => {
    if (state.workspaces !== previous.workspaces) syncTabs(state.workspaces);
  });
  const stopComposer = useComposerStore.subscribe((state, previous) => {
    if (restoring) return;
    const inbox = DASHBOARD_INBOX_COLUMN_ID;
    if (state.draftBySession[inbox] !== previous.draftBySession[inbox]
      || state.mentionTokensBySession[inbox] !== previous.mentionTokensBySession[inbox]
      || (state.dashboardImagesBySession !== previous.dashboardImagesBySession
        && [...imageSessions].some(id => state.dashboardImagesBySession[id] !== previous.dashboardImagesBySession[id]))) {
      generation += 1;
    }
    if (state.draftBySession === previous.draftBySession
      && state.paneSendsBySession === previous.paneSendsBySession
      && state.unpersistedBySession === previous.unpersistedBySession) return;
    for (const sessionId of tabs.keys()) {
      const text = state.draftBySession[sessionId];
      const oldText = previous.draftBySession[sessionId];
      if (!loadConfirmed && text !== oldText) editedBeforeLoad.add(sessionId);
      if (state.unpersistedBySession[sessionId] !== previous.unpersistedBySession[sessionId]
        || state.paneSendsBySession[sessionId] !== previous.paneSendsBySession[sessionId] || (oldText && !text)) {
        generation += 1;
        persist(sessionId);
      } else if (text !== oldText) {
        generation += 1;
        schedule(sessionId);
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
    if (loadConfirmed) editedBeforeLoad.clear();
    for (const [tabId, write] of outbox) void send(tabId, write);
  };
  const readDrafts = () => Promise.resolve().then(() => loadReloadDrafts()).then(result => {
    if (disposed) return;
    loadConfirmed = Number.isSafeInteger(result?.nextSeq) && Array.isArray(result?.entries);
    if (loadConfirmed) nextSeq = Math.max(nextSeq, result.nextSeq + 1);
    for (const entry of Array.isArray(result?.entries) ? result.entries : []) {
      if (typeof entry?.tabId !== "string" || typeof entry.payload !== "string") continue;
      held.add(entry.tabId);
      const saved = parseSaved(entry.payload);
      if (saved) waiting.set(entry.tabId, saved);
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
      const composer = useComposerStore.getState();
      if (composer.draftBySession[DASHBOARD_INBOX_COLUMN_ID] || composer.mentionTokensBySession[DASHBOARD_INBOX_COLUMN_ID]?.length
        || [...imageSessions].some(id => composer.dashboardImagesBySession[id]?.length)) return false;
      const excluded = [...tabs.keys()].some(id =>
        (composer.unpersistedBySession[id] && composer.draftBySession[id]) ||
        composer.paneSendsBySession[id]?.some(draft => draft.savable !== true));
      return !disposed && outbox.size === 0 && loadConfirmed && !excluded;
    }
    return false;
  };
  prepareDrafts = prepare;

  window.addEventListener("pagehide", flush);
  return () => {
    if (prepareDrafts === prepare) prepareDrafts = undefined;
    disposed = true;
    window.removeEventListener("pagehide", flush);
    clearTimeout(timer);
    clearTimeout(retryTimer);
    stopComposer();
    stopLayout();
    flush();
  };
}
