/**
 * Which finished children the dashboard list folds away. Every window records what it has
 * on screen, and which of its own children ended a reply with nothing left; the windows
 * share one localStorage, so any of them can read that, also after a restart.
 */
import { liveWindowLabels } from "./liveWindows";
import type { DashboardCardModel } from "../components/dashboard/dashboardModel";
import { hasIdlePrompt, readTail } from "../components/layout/tabSweep";
import { useComposerStore } from "../stores/composerStore";
import { useDashboardViewStore } from "../stores/dashboardViewStore";
import { usePaneMetadataStore } from "../stores/paneMetadataStore";
import { useSessionAttentionStore } from "../stores/sessionAttentionStore";
import { useUiStore } from "../stores/uiStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import type { PaneTab } from "../types";
import { resolveRenderedTabId } from "./agentDormancy";
import { FINISHED_CHILD_WAIT_MS, finishedChildState } from "./finishedChildren";
import { humanSentAnswer } from "./humanSent";
import { sessionsWithUnsentDrafts } from "./paneCloseImpact";
import type { Seat } from "./seat";
import { resolveTabMark } from "./tabMark";
import { windowLabel } from "./windowContext";

/** Newest finished children of one parent that still wait before they are folded. */
const KEPT_PER_PARENT = 3;
/** The CLI may still be drawing its last frame right after a reply. */
const SETTLE_MS = 3_000;
const LOOK_EVERY_MS = 5_000;
const LOOK_AGAIN_MS = 60_000;
/** The hook and the record can time one reply's end a little apart. */
const SAME_REPLY_MS = 60_000;
const SCREEN_ROWS = 40;
/** Keeps the records of tabs that are gone from piling up for ever. */
const KEPT_RECORDS = 1_000;
const RECORD_PREFIX = "mycmux.dormantFinished.v1:";
const SCREEN_PREFIX = "mycmux.childScreen.v1:";

interface WindowScreen {
  /** Tab ids on screen. */
  on: string[];
  /** When a tab left the screen, kept for as long as it matters. */
  left: Record<string, number>;
  /** Session ids with something unsent in a reply box. */
  drafts: string[];
  /** Only this window's locks, so a peer cannot echo them back after release. */
  closing: string[];
}

function readJson(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    console.warn("[mycmux] could not keep what the finished children need:", error);
  }
}

interface FinishedRecord {
  /** Both times tell one reply from the next. */
  endedAt: number;
  startedAt: number | null;
  /** Its tab left the screen since: something may have been typed into the terminal. */
  recheck?: boolean;
}

const isTime = (value: unknown): value is number => Number.isFinite(value);

function readRecord(conversationId: string): FinishedRecord | null {
  const value = readJson(RECORD_PREFIX + conversationId) as Partial<Record<keyof FinishedRecord, unknown>> | null;
  return isTime(value?.endedAt)
    ? { endedAt: value.endedAt, startedAt: isTime(value.startedAt) ? value.startedAt : null, recheck: value.recheck === true }
    : null;
}

/** When the reply of this conversation ended with nothing left, or null. */
export function finishedRecord(conversationId: string): number | null {
  return readRecord(conversationId)?.endedAt ?? null;
}

function isSameReply(record: Pick<FinishedRecord, "endedAt" | "startedAt">, seat: Seat): boolean {
  return seat.turn_ended_at === record.endedAt && seat.turn_started_at === record.startedAt;
}

// Another window, or another build, wrote this: take only what has the right shape.
function readWindowScreen(label: string): WindowScreen {
  const value = (readJson(SCREEN_PREFIX + label) ?? {}) as Partial<Record<keyof WindowScreen, unknown>>;
  const strings = (list: unknown) => Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
  const left = Object.entries(value.left ?? {}).filter((entry): entry is [string, number] => isTime(entry[1]));
  return { on: strings(value.on), left: Object.fromEntries(left), drafts: strings(value.drafts), closing: strings(value.closing) };
}

function allTabs(): PaneTab[] {
  return useWorkspaceListStore.getState().workspaces.flatMap((workspace) => workspace.panes.flatMap((pane) => pane.tabs));
}

function conversationOf(tab: PaneTab): string | undefined {
  return usePaneMetadataStore.getState().metadata[tab.sessionId]?.agentSessionId ?? tab.agentSessionId ?? tab.claudeSessionId;
}

/** What this window shows now: behind the dashboard too, the selected tab of every pane, and the tab typing goes to. */
function ownScreen(columns: readonly string[]): { on: string[]; drafts: string[] } {
  const { workspaces, activeWorkspaceId } = useWorkspaceListStore.getState();
  const active = workspaces.find((workspace) => workspace.id === activeWorkspaceId) ?? workspaces[0];
  const shown = (active?.panes ?? []).flatMap((pane) => resolveRenderedTabId(pane) ?? []);
  // Coming back to a workspace can give the typing back to a tab its pane no longer shows.
  const input = useUiStore.getState().activePaneId;
  const typedInto = allTabs().filter((tab) => tab.sessionId === input).map((tab) => tab.id);
  const composer = useComposerStore.getState();
  return {
    on: [...new Set([...shown, ...typedInto, ...columns])],
    drafts: sessionsWithUnsentDrafts([
      ...Object.keys(composer.draftBySession),
      ...Object.keys(composer.dashboardImagesBySession),
      ...Object.keys(composer.mentionTokensBySession),
      ...Object.keys(composer.pendingBySession),
      ...Object.keys(composer.paneSendsBySession),
    ], composer),
  };
}

export interface ScreenAcrossWindows {
  on: ReadonlySet<string>;
  left: ReadonlyMap<string, number>;
  drafts: ReadonlySet<string>;
}

export function screenAcrossWindows(columns: readonly string[], windows: readonly string[]): ScreenAcrossWindows {
  const own = ownScreen(columns);
  const on = new Set(own.on);
  const drafts = new Set(own.drafts);
  const left = new Map<string, number>();
  // When a tab left a screen still counts after that window is closed.
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(SCREEN_PREFIX)) continue;
    for (const [id, at] of Object.entries(readWindowScreen(key.slice(SCREEN_PREFIX.length)).left)) {
      left.set(id, Math.max(at, left.get(id) ?? 0));
    }
  }
  const label = windowLabel();
  for (const other of windows) {
    if (other === label) continue;
    const stored = readWindowScreen(other);
    for (const id of stored.on) on.add(id);
    for (const id of stored.drafts) drafts.add(id);
  }
  return { on, left, drafts };
}

/**
 * Sessions with something unsent in a reply box of any open window: a window other than
 * the tab's own can write to it. Ask the returned function again right before ending one.
 */
export async function watchUnsentAcrossWindows(): Promise<() => ReadonlySet<string>> {
  let windows: string[] = [];
  try {
    windows = await liveWindowLabels();
  } catch {
    // Without the window list, every record counts: a stale one only keeps a tab.
    try {
      windows = Object.keys(localStorage).filter((key) => key.startsWith(SCREEN_PREFIX))
        .map((key) => key.slice(SCREEN_PREFIX.length));
    } catch { /* No storage, no other window to read. */ }
  }
  return () => screenAcrossWindows([], windows).drafts;
}

export type FoldSource = Pick<DashboardCardModel, "tab" | "seat" | "agentKind" | "metadata">;

/** A CLI that exited, as after dormancy, keeps the end its record remembers. */
function asEnded(seat: Seat, endedAt: number): Seat {
  return seat.kind === "stopped" ? { ...seat, kind: "ended", turn_ended_at: endedAt, since: null } : seat;
}

function sameStoppedReply(seat: Seat, endedAt: number): boolean {
  return (seat.turn_ended_at ?? endedAt) <= endedAt + SAME_REPLY_MS && (seat.turn_started_at ?? 0) <= endedAt;
}

/** A CLI that exited, read as the ended reply its record remembers, when it is that reply. */
export function seatWithRecord(seat: Seat, conversationId: string | null | undefined): Seat {
  if (seat.kind !== "stopped" || !conversationId) return seat;
  const endedAt = finishedRecord(conversationId);
  return endedAt !== null && sameStoppedReply(seat, endedAt) ? asEnded(seat, endedAt) : seat;
}

/** The tab ids to fold under "finished children". */
export function foldedChildren(
  cards: readonly FoldSource[],
  screen: ScreenAcrossWindows,
  now: number,
): Set<string> {
  const byParent = new Map<string, { id: string; sessionId: string; endedAt: number; waited: boolean; unchecked: boolean }[]>();
  for (const { tab, seat, agentKind, metadata } of cards) {
    const conversationId = metadata?.agentSessionId ?? tab.agentSessionId ?? tab.claudeSessionId;
    if (!tab.delegatedByTabId || !seat || !conversationId) continue;
    const record = readRecord(conversationId);
    if (!record) continue;
    const { endedAt } = record;
    // An exited CLI is timed again from its transcript; a live one has to be the very reply that was checked.
    if (seat.kind === "stopped" && !sameStoppedReply(seat, endedAt)) continue;
    if (seat.kind === "ended" && !isSameReply(record, seat)) continue;
    const state = finishedChildState(
      { ...tab, agentKind: tab.agentKind ?? (agentKind === "none" ? undefined : agentKind) },
      asEnded(seat, endedAt), now);
    if (state !== "finished" && state !== "just_finished") continue;
    if (humanSentAnswer([tab.sessionId, conversationId], tab.delegatedAt) !== "not_sent") continue;
    // The parent tab can switch conversations; each has its own newest three.
    const parent = JSON.stringify([tab.delegatedByTabId, tab.delegatedByAgentSessionId]);
    const siblings = byParent.get(parent) ?? [];
    siblings.push({ id: tab.id, sessionId: tab.sessionId, endedAt, waited: state === "finished",
      unchecked: seat.kind === "ended" && !!record.recheck });
    byParent.set(parent, siblings);
  }
  const folded = new Set<string>();
  for (const siblings of byParent.values()) {
    siblings.sort((a, b) => b.endedAt - a.endedAt).forEach((child, index) => {
      if (child.unchecked || screen.on.has(child.id) || screen.drafts.has(child.sessionId)) return;
      // One that was opened waits again from the moment it left the screen.
      if (now - (screen.left.get(child.id) ?? -Infinity) < FINISHED_CHILD_WAIT_MS) return;
      if (child.waited || index >= KEPT_PER_PARENT) folded.add(child.id);
    });
  }
  return folded;
}

/** Runs once in every window. Returns how to stop it. */
export function startFinishedChildWatch(readScreen = readTail): () => void {
  const label = windowLabel();
  // What was on screen before a reload has left it, unless it still shows.
  let screen = readWindowScreen(label);
  let written = "";
  const checking = new Set<string>();
  const notBefore = new Map<string, number>();
  let stopped = false;

  const publish = () => {
    const now = Date.now();
    const view = useDashboardViewStore.getState();
    const own = ownScreen(view.open ? view.chatColumnTabIds : []);
    const left = Object.fromEntries(Object.entries(screen.left).filter(([, at]) => now - at < FINISHED_CHILD_WAIT_MS));
    const gone = screen.on.filter((id) => !own.on.includes(id));
    for (const id of gone) left[id] = now;
    if (gone.length) checkAgain(gone);
    screen = { ...own, left, closing: useComposerStore.getState().closingByWindow.get(label) ?? [] };
    const json = JSON.stringify(screen);
    if (json === written) return;
    written = json;
    writeJson(SCREEN_PREFIX + label, screen);
  };

  /** The user may have typed into these while they showed. */
  const checkAgain = (tabIds: readonly string[]) => {
    for (const tab of allTabs()) {
      const conversationId = tabIds.includes(tab.id) && tab.delegatedByTabId ? conversationOf(tab) : undefined;
      const record = conversationId ? readRecord(conversationId) : null;
      if (!conversationId || !record) continue;
      writeJson(RECORD_PREFIX + conversationId, { ...record, recheck: true });
      notBefore.delete(conversationId);
    }
  };

  const look = (sessionId: string, conversationId: string, reply: FinishedRecord) => {
    checking.add(conversationId);
    void readScreen(sessionId, SCREEN_ROWS).then((rows) => {
      const latest = useSessionAttentionStore.getState().seatBySession[sessionId];
      if (stopped || latest?.kind !== "ended" || !isSameReply(reply, latest)) return;
      // Only an input box that is there and empty counts. This also covers the commands
      // Codex leaves running, which the backend cannot count; its screen names them.
      const clear = hasIdlePrompt(rows);
      writeJson(RECORD_PREFIX + conversationId, clear ? reply : null);
      if (!clear) notBefore.set(conversationId, Date.now() + LOOK_AGAIN_MS);
    }).catch(() => {
      notBefore.set(conversationId, Date.now() + LOOK_AGAIN_MS);
    }).finally(() => checking.delete(conversationId));
  };

  const record = () => {
    const now = Date.now();
    const seats = useSessionAttentionStore.getState().seatBySession;
    const metadata = usePaneMetadataStore.getState().metadata;
    for (const tab of allTabs()) {
      if (!tab.delegatedByTabId) continue;
      const conversationId = conversationOf(tab);
      const seat = seats[tab.sessionId];
      // These say nothing about a new reply, so what is known stays.
      if (!conversationId || !seat || seat.kind === "idle" || seat.kind === "stopped" || seat.kind === "unknown"
        || (seat.kind === "ended" && seat.turn_ended_at === null)) continue;
      const agentKind = tab.agentKind ?? metadata[tab.sessionId]?.agentKind ?? resolveTabMark(tab)?.kind;
      const state = finishedChildState({ ...tab, agentKind: agentKind as typeof tab.agentKind }, seat, now);
      const endedAt = seat.turn_ended_at;
      const recorded = readRecord(conversationId);
      if ((state !== "finished" && state !== "just_finished") || endedAt === null) {
        if (recorded !== null) writeJson(RECORD_PREFIX + conversationId, null);
        notBefore.delete(conversationId);
        continue;
      }
      // A reply can start and end between two reads, with no working state in between.
      if (recorded && !isSameReply(recorded, seat)) {
        writeJson(RECORD_PREFIX + conversationId, null);
        notBefore.delete(conversationId);
      } else if (recorded && !recorded.recheck) continue;
      if (now - endedAt < SETTLE_MS || checking.has(conversationId) || now < (notBefore.get(conversationId) ?? 0)) continue;
      look(tab.sessionId, conversationId, { endedAt, startedAt: seat.turn_started_at });
    }
  };

  // Age alone must not drop a record: a dormant child may be opened again months later.
  try {
    const open = new Set(allTabs().map((tab) => RECORD_PREFIX + conversationOf(tab)));
    Object.keys(localStorage)
      .filter((key) => key.startsWith(RECORD_PREFIX) && !open.has(key))
      .map((key) => ({ key, endedAt: finishedRecord(key.slice(RECORD_PREFIX.length)) ?? 0 }))
      .sort((a, b) => b.endedAt - a.endedAt)
      .forEach(({ key, endedAt }, index) => {
        if (!endedAt || index >= KEPT_RECORDS) localStorage.removeItem(key);
      });
  } catch { /* Old records only take room. */ }
  /** A window that closes takes its screen with it, a column still open included. */
  const leave = () => {
    const now = Date.now();
    screen = { ...screen, closing: [], left: { ...screen.left, ...Object.fromEntries(screen.on.map((id) => [id, now])) } };
    written = "";
    writeJson(SCREEN_PREFIX + label, screen);
  };
  const syncPeer = (other: string) => {
    if (other !== label) useComposerStore.getState().setWindowClosing(other, readWindowScreen(other).closing);
  };
  const peerChanged = (event: StorageEvent) => {
    if (event.key?.startsWith(SCREEN_PREFIX)) syncPeer(event.key.slice(SCREEN_PREFIX.length));
  };
  window.addEventListener("storage", peerChanged);
  // A dashboard opened during termination may have missed the first storage event.
  void liveWindowLabels().then(windows => {
    if (!stopped) for (const label of windows) syncPeer(label);
  }).catch(() => {});
  window.addEventListener("pagehide", leave);
  publish();
  record();
  // Subscribers run before React draws again, so a tab that just left the screen has its time.
  const stops = [
    useWorkspaceListStore.subscribe(publish),
    useDashboardViewStore.subscribe(publish),
    useComposerStore.subscribe(publish),
    useUiStore.subscribe(publish),
    useSessionAttentionStore.subscribe((state, previous) => {
      if (state.seatBySession !== previous.seatBySession) record();
    }),
  ];
  const timer = window.setInterval(record, LOOK_EVERY_MS);
  return () => {
    stopped = true;
    window.clearInterval(timer);
    window.removeEventListener("storage", peerChanged);
    window.removeEventListener("pagehide", leave);
    for (const stop of stops) stop();
  };
}
