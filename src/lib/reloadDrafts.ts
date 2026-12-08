import { useComposerStore, type PaneSendDraft } from "../stores/composerStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import type { Workspace } from "../types";

const SAVE_INTERVAL_MS = 150;
const STORAGE_PREFIX = "mycmux:reload-draft:v1:";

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

export function installReloadDraftPersistence(windowLabel: string): () => void {
  let storage: Storage;
  try { storage = window.sessionStorage; }
  catch { return () => {}; }

  const key = (tabId: string) => STORAGE_PREFIX + JSON.stringify([windowLabel, tabId]);
  let tabs = new Map<string, string>();
  let restoring = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dirty = new Set<string>();

  const persist = (sessionId: string): void => {
    dirty.delete(sessionId);
    const tabId = tabs.get(sessionId);
    if (!tabId) return;
    const composer = useComposerStore.getState();
    const text = composer.draftBySession[sessionId] ?? "";
    const pending = (composer.paneSendsBySession[sessionId] ?? [])
      .filter(draft => draft.provisional === undefined && draft.savable === true)
      .map(({ id, text, reloadOrigin }) => ({ id, text, reloadOrigin }));
    try {
      if (composer.unpersistedBySession[sessionId]) {
        // The terminal line was moved into this session's composer: store nothing.
        storage.removeItem(key(tabId));
      } else if (text || pending.length) {
        storage.setItem(key(tabId), JSON.stringify({ sessionId, text, pending } satisfies SavedDraft));
      } else {
        storage.removeItem(key(tabId));
      }
    } catch {
      // Quota or disabled storage must never interrupt editing or a PTY send.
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
    try {
      const stored = storage.getItem(key(tabId));
      if (!stored) {
        persist(sessionId);
        return;
      }
      const saved = JSON.parse(stored) as Partial<SavedDraft> | null;
      if (saved?.sessionId !== sessionId) return;
      const composer = useComposerStore.getState();
      if (typeof saved.text === "string" && saved.text && !composer.draftBySession[sessionId]) {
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
      persist(sessionId);
    } catch {
      // A malformed or inaccessible entry has no effect on the live draft.
    }
  };

  const syncTabs = (workspaces: readonly Workspace[]): void => {
    const previous = tabs;
    tabs = terminalTabs(workspaces);
    for (const [sessionId, tabId] of previous) {
      if (tabs.get(sessionId) === tabId) continue;
      dirty.delete(sessionId);
      try { storage.removeItem(key(tabId)); } catch { /* storage can be disabled */ }
    }
    restoring = true;
    try {
      for (const [sessionId, tabId] of tabs) {
        if (previous.get(sessionId) !== tabId) restore(sessionId, tabId);
      }
    } finally {
      restoring = false;
    }
  };

  syncTabs(useWorkspaceListStore.getState().workspaces);
  const stopLayout = useWorkspaceListStore.subscribe((state, previous) => {
    if (state.workspaces !== previous.workspaces) syncTabs(state.workspaces);
  });
  const stopComposer = useComposerStore.subscribe((state, previous) => {
    if (restoring || (state.draftBySession === previous.draftBySession
      && state.paneSendsBySession === previous.paneSendsBySession
      && state.unpersistedBySession === previous.unpersistedBySession)) return;
    for (const sessionId of tabs.keys()) {
      const text = state.draftBySession[sessionId];
      const oldText = previous.draftBySession[sessionId];
      if (state.unpersistedBySession[sessionId] !== previous.unpersistedBySession[sessionId]
        || state.paneSendsBySession[sessionId] !== previous.paneSendsBySession[sessionId] || (oldText && !text)) {
        persist(sessionId);
      } else if (text !== oldText) {
        schedule(sessionId);
      }
    }
  });
  window.addEventListener("pagehide", flush);
  return () => {
    window.removeEventListener("pagehide", flush);
    stopComposer();
    stopLayout();
    flush();
  };
}
