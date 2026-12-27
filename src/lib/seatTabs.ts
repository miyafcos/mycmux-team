/**
 * Tells the backend which tabs this window holds, running or not, and who asked for
 * whom. The backend works out what every one of them is doing (`seat.ts`).
 */
import { onDormancyChanged, sessionDormant } from "./agentDormancy";
import { useSessionAttentionStore } from "../stores/sessionAttentionStore";
import { usePaneMetadataStore, type PaneMetadata } from "../stores/paneMetadataStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import type { PaneTab, Workspace } from "../types";
import { hasHumanSent, onHumanSentChanged } from "./humanSent";
import { setSeatDone, setSeatTabs, type SeatTab } from "./ipc";
import { paneTabKind } from "./paneKindCapabilities";
import { isRestorableTab } from "./tabLifecycle";
import { resolveTabMark } from "./tabMark";
import { getAllWindows } from "@tauri-apps/api/window";
import { CHILD_WINDOW_LABEL_PREFIX, MAIN_WINDOW_LABEL, windowLabel } from "./windowContext";
import { listenForPeerSocketCommandEvent, requestPeerSocketCommand } from "./socketCommandWindows";
import { TERMINAL_IPC_TIMEOUT_MS, withTerminalDeadline } from "./terminalDeadline";

const GATHER_MS = 100;

interface SeatTabSource {
  workspaces: readonly Workspace[];
  metadata: Record<string, PaneMetadata | undefined>;
  dormant: typeof sessionDormant;
  wroteTo: (id: string | null | undefined) => boolean;
}

function parentTabId(tab: PaneTab): string | null {
  return tab.origin?.kind === "human" ? null : tab.delegatedByTabId ?? tab.origin?.parentTabId ?? null;
}

export function listSeatTabs({ workspaces, metadata, dormant, wroteTo }: SeatTabSource): SeatTab[] {
  return workspaces
    .flatMap((workspace) => workspace.panes.flatMap((pane) => pane.tabs))
    // A document has nothing to be doing; the backend would only find its state unknown.
    .filter((tab) => isRestorableTab(tab) && paneTabKind(tab) === "terminal")
    .map((tab) => {
      const known = metadata[tab.sessionId];
      const agentSessionId = known?.agentSessionId ?? tab.agentSessionId ?? tab.claudeSessionId ?? null;
      const parent = parentTabId(tab);
      return {
        tabId: tab.id,
        sessionId: tab.sessionId,
        agentKind: known?.agentKind ?? tab.agentKind ?? resolveTabMark(tab)?.kind ?? null,
        agentSessionId,
        accountId: tab.agentAccountId ?? null,
        parentTabId: parent,
        parentAgentSessionId: parent && (tab.delegatedByAgentSessionId ?? null),
        dormant: dormant(tab.sessionId, agentSessionId),
        humanWrote: wroteTo(tab.sessionId) || wroteTo(agentSessionId),
      };
    });
}

const TAB_EVENTS = { request: "mycmux://seat-tabs-sync", response: "mycmux://seat-tabs-synced" };
let flushLocal: (() => Promise<boolean>) | undefined;

export function listenForSeatTabSync(ready: () => Promise<void>) {
  return listenForPeerSocketCommandEvent(request => request.cmd === "seat.tabs",
    async () => flushLocal?.() ?? false, ready, TAB_EVENTS);
}

/** Only the backend chooses a conversation. A window acknowledges its own publication. */
export async function syncSeatTabsForGrok(): Promise<boolean> {
  const sync = async () => {
    const receivedAt = Date.now();
    const context = { command: "seat.tabs", receivedAt, deadline: receivedAt + TERMINAL_IPC_TIMEOUT_MS };
    const peers = (await getAllWindows()).filter(({ label }) => label !== windowLabel()
      && (label === MAIN_WINDOW_LABEL || label.startsWith(CHILD_WINDOW_LABEL_PREFIX)));
    const results = await Promise.all([flushLocal?.(), ...peers.map(({ label }) =>
      requestPeerSocketCommand(label, context.command, null, context, { events: TAB_EVENTS }))]);
    return results.every(result => result === true);
  };
  return withTerminalDeadline(sync(), "seat.tabs").catch(() => false);
}

/** Runs once in every window. Returns how to stop it. */
export function startSeatTabs(): () => void {
  let sent = "";
  const brought = new Set<string>();
  let timer: number | undefined;
  let stopped = false;

  let publication: Promise<void> | undefined;
  const send = async () => {
    window.clearTimeout(timer);
    timer = undefined;
    const tabs = listSeatTabs({
      workspaces: useWorkspaceListStore.getState().workspaces,
      metadata: usePaneMetadataStore.getState().metadata,
      dormant: sessionDormant,
      wroteTo: hasHumanSent,
    });
    const list = JSON.stringify(tabs);
    if (list === sent) return;
    sent = list;
    try {
      publication = setSeatTabs(tabs);
      await publication;
      if (stopped || sent !== list) return;
      await bringDoneMarks(tabs, brought);
    } catch (error) {
      if (stopped || sent !== list) return;
      sent = "";
      console.warn("[mycmux] could not hand over the list of tabs:", error);
      later(1_000);
    }
  };
  const later = (wait = GATHER_MS) => {
    if (!stopped) timer ??= window.setTimeout(() => void send(), wait);
  };

  const flush = async () => {
    while (!stopped) {
      void send();
      const pending = publication;
      if (!pending) return false;
      const accepted = await pending.then(() => true, () => false);
      if (pending === publication) return accepted && !stopped && sent !== "";
    }
    return false;
  };
  flushLocal = flush;
  void send();
  const stops = [
    useWorkspaceListStore.subscribe((state, previous) => {
      if (state.workspaces !== previous.workspaces) void send();
    }),
    usePaneMetadataStore.subscribe((state, previous) => {
      if (state.metadata !== previous.metadata) later();
    }),
    onDormancyChanged(() => later()),
    onHumanSentChanged(() => later()),
  ];
  return () => {
    stopped = true;
    if (flushLocal === flush) flushLocal = undefined;
    window.clearTimeout(timer);
    for (const stop of stops) stop();
  };
}

/**
 * Up to 0.91.4 only the window kept what was marked as done. Each tab's mark is handed
 * over once, when the tab first appears in the list. The backend drops one that a later
 * reply or a later click has cleared, so doing it at every start is harmless.
 */
async function bringDoneMarks(tabs: readonly SeatTab[], brought: Set<string>): Promise<void> {
  const marks = useSessionAttentionStore.getState().doneMarkByTab;
  for (const { tabId, sessionId } of tabs) {
    if (brought.has(tabId)) continue;
    const at = marks.get(tabId);
    if (at !== undefined) await setSeatDone(sessionId, at, true, tabId);
    brought.add(tabId);
  }
}

/** "Mark as done" and its undo. The window's own record is what 0.91.4 reads after a downgrade. */
export function markConversationDone(tab: Pick<PaneTab, "id" | "sessionId">, done: boolean): void {
  const at = done ? Date.now() : null;
  const store = useSessionAttentionStore.getState();
  if (at === null) store.clearDoneMark(tab.id);
  else store.markDone(tab.id, at);
  void (async () => setSeatDone(tab.sessionId, at, false, tab.id))().catch((error: unknown) => {
    console.warn("[mycmux] could not record that a conversation is done:", error);
  });
}
