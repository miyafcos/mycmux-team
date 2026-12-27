import { create, type StoreApi } from "zustand";
import { windowLabel } from "../lib/windowContext";

import { readAwake } from "../lib/awakeClock";
import { getPtyMetadataSnapshot, getSessionScrollback, type PtyMetadataSnapshot } from "../lib/ipc";
import type { Seat } from "../lib/seat";
import { fingerprintDormancySemanticState } from "../lib/agentDormancy";
import { sessionDraft } from "../lib/inputLineDraft";
import { detectPromptShape } from "../lib/promptShape";
import { resolveStallVerdict } from "../lib/stallVerdict";
import type { SessionActivity } from "../lib/sessionStatusSignals";
import type { PaneTab } from "../types";
import { hasTerminalBuffer } from "../components/terminal/XTermWrapper";
import {
  getQueuedInputPreview,
  readTail,
  TAB_SWEEP_IDLE_MS,
  TAB_SWEEP_TAIL_LINES,
} from "../components/layout/tabSweep";
import { processStatusReasonForTab } from "../components/layout/socketCommands";
import { usePaneMetadataStore, useWorkspaceListStore } from "./workspaceStore";
import { useSessionAttentionStore } from "./sessionAttentionStore";

export const STALL_CHECK_INTERVAL_MS = 30_000;
export const STALL_STAGE_TWO_LIMIT = 5;

export type StallReason = "no_output" | "queued_input" | "silent" | "pty_dead";

export interface StallEntry {
  sessionId: string;
  reason: StallReason;
  since: number;
  detail?: string;
  /** Activity stamps at the time the screen was read, in source order. */
  activity?: readonly number[];
  unreadable?: boolean;
}

export interface StallStageOneSession {
  sessionId: string;
  type: PaneTab["type"];
  seat?: Seat;
  lastLogAt?: number;
  lastOutputAt?: number;
  screenStatusAt?: number;
  agentStatusAt?: number;
  processStatusReason: string | null;
  hasLivePty: boolean;
  hasTerminalBuffer: boolean;
  processActivity?: SessionActivity;
  /** How long it has been quiet while this window was awake. Without it, the two clocks decide. */
  quietMs?: number;
}

export interface StallStageOneCandidate {
  sessionId: string;
  since: number;
  ptyDead: boolean;
  processActivity: SessionActivity;
  /** A reply is being written: text left in the box is not what is stuck. */
  replying?: true;
}

interface ScreenObservation {
  endOffset: number;
  semanticFingerprint: string | null;
  screenAdvanced: boolean;
  lastActivityAt: number;
}

export function observeScreenActivity(
  previous: ScreenObservation | undefined,
  endOffset: number,
  semanticFingerprint: string | null,
  now: number,
): ScreenObservation {
  const screenAdvanced = previous !== undefined && (
    previous.semanticFingerprint === null || semanticFingerprint === null
      ? previous.endOffset !== endOffset
      : previous.semanticFingerprint !== semanticFingerprint
  );
  return {
    endOffset,
    semanticFingerprint,
    screenAdvanced,
    lastActivityAt: !previous || screenAdvanced ? now : previous.lastActivityAt,
  };
}

export type PeerSilence = Record<string, Record<string, number>>;

interface StallStoreState {
  peerSilence: PeerSilence;
  entries: Record<string, StallEntry>;
  /** The sleep count of `readAwake` after which the screens of these entries were read. */
  sleeps: number;
  replaceEntries: (entries: Record<string, StallEntry>) => void;
}

export const useStallStore = create<StallStoreState>((set) => ({
  entries: {},
  peerSilence: {},
  sleeps: 0,
  replaceEntries: (entries) => set((state) => state.entries === entries ? state : { entries }),
}));

// The owning window reads the screen. Other windows need only a time for each silent row,
// never the text of a draft or a second watchdog finding.
export function shareSilentSessions(label: string, store: StoreApi<StallStoreState>): () => void {
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel("mycmux-silent-sessions");
  } catch {
    return () => {};
  }
  let sent = "";
  const publish = (join = false, force = false) => {
    const silent = Object.fromEntries(Object.values(store.getState().entries)
      .filter(entry => entry.reason === "silent").map(entry => [entry.sessionId, entry.since]));
    const key = JSON.stringify(silent);
    if (!force && sent === key) return;
    sent = key;
    channel.postMessage({ label, silent, join });
  };
  channel.onmessage = ({ data }) => {
    if (!data || typeof data.label !== "string" || data.label === label || !data.silent || typeof data.silent !== "object") return;
    const peerSilence = { ...store.getState().peerSilence };
    if (Object.keys(data.silent).length) peerSilence[data.label] = data.silent;
    else delete peerSilence[data.label];
    store.setState({ peerSilence });
    if (data.join) publish(false, true);
  };
  const stop = store.subscribe((state, previous) => {
    if (state.entries !== previous.entries) publish();
  });
  publish(true);
  return () => {
    stop();
    channel.postMessage({ label, silent: {} });
    channel.close();
  };
}

export function latestStallActivityAt(session: Pick<StallStageOneSession, "lastLogAt" | "screenStatusAt" | "agentStatusAt" | "lastOutputAt">): number {
  return Math.max(session.lastLogAt ?? 0, session.screenStatusAt ?? 0, session.agentStatusAt ?? 0, session.lastOutputAt ?? 0);
}

/**
 * Quiet means something only while a reply is being written: such a conversation stays
 * "working" however long its terminal says nothing. Text left in the box, and a terminal
 * that is gone, matter only when nothing runs and nothing waits for the user.
 */
export function stallApplies(reason: StallReason, seat: Seat | undefined): boolean {
  if (seat?.dormant) return false;
  if (reason === "silent" || reason === "no_output") return seat?.kind === "working";
  return !seat || seat.kind === "idle" || seat.kind === "stopped";
}

export function selectStallCandidates(
  sessions: readonly StallStageOneSession[],
  now: number,
): StallStageOneCandidate[] {
  const candidates: StallStageOneCandidate[] = [];
  for (const session of sessions) {
    if (session.type === "browser" || session.type === "online") continue;
    if (!stallApplies("silent", session.seat) && !stallApplies("queued_input", session.seat)) continue;
    const since = latestStallActivityAt(session);
    if (session.processStatusReason === "no_live_pty_session") {
      candidates.push({ sessionId: session.sessionId, since, ptyDead: true, processActivity: session.processActivity ?? "unknown" });
      continue;
    }
    if (!session.hasLivePty && !session.hasTerminalBuffer) continue;
    if ((session.quietMs ?? now - since) < TAB_SWEEP_IDLE_MS) continue;
    candidates.push({ sessionId: session.sessionId, since, ptyDead: false, processActivity: session.processActivity ?? "unknown",
      ...(stallApplies("queued_input", session.seat) ? {} : { replying: true as const }) });
  }
  return candidates;
}

// Claude paints an example inside an empty prompt and a status line below
// the input box. Neither is a draft. Keep actual edits, including wrapped lines.
function stallInputPreview(sessionId: string, tail: readonly string[]): string | undefined {
  let prompt = tail.length - 1;
  while (prompt >= 0 && !/^\s*❯/u.test(tail[prompt])) prompt--;
  if (prompt < 0) return getQueuedInputPreview(tail);
  const end = tail.findIndex((line, index) => index > prompt && /^\s*[─━]{3,}\s*$/u.test(line));
  const draft = sessionDraft(sessionId);
  if (draft.text || !draft.clean) return getQueuedInputPreview(tail);
  const input = tail.slice(prompt, end < 0 ? undefined : end);
  if (/^\s*❯\s*Try "[^"]+"\s*$/u.test(input[0])) {
    input[0] = "❯";
  }
  return getQueuedInputPreview(input);
}

export function classifyStallCandidate(
  candidate: StallStageOneCandidate,
  tail: readonly string[],
  screenAdvanced = false,
  screenSilentMs = 0,
): StallEntry | null {
  const queuedInput = candidate.replying ? undefined : stallInputPreview(candidate.sessionId, tail);
  const verdict = resolveStallVerdict({
    processActivity: candidate.processActivity ?? "unknown",
    queuedInput: Boolean(queuedInput),
    screenAdvanced,
    screenSilentMs,
    promptShape: detectPromptShape(tail),
    ptyAlive: !candidate.ptyDead,
  }, TAB_SWEEP_IDLE_MS);
  if (verdict.state === "waiting" && verdict.reason === "queued_input") {
    return {
      sessionId: candidate.sessionId,
      reason: "queued_input",
      since: candidate.since,
      detail: Array.from(queuedInput!).slice(0, 120).join(""),
    };
  }
  if (verdict.state === "stalled" && verdict.reason === "pty_dead") {
    return { sessionId: candidate.sessionId, reason: "pty_dead", since: candidate.since };
  }
  if (verdict.state === "stalled" && verdict.reason === "silent") {
    return { sessionId: candidate.sessionId, reason: "silent", since: candidate.since };
  }
  return null;
}

function stageTwoSlice(candidates: readonly StallStageOneCandidate[], cursor: number): StallStageOneCandidate[] {
  const tailCandidates = candidates.filter((candidate) => !candidate.ptyDead);
  if (tailCandidates.length <= STALL_STAGE_TWO_LIMIT) return tailCandidates;
  const selected: StallStageOneCandidate[] = [];
  for (let offset = 0; offset < STALL_STAGE_TWO_LIMIT; offset += 1) {
    selected.push(tailCandidates[(cursor + offset) % tailCandidates.length]);
  }
  return selected;
}

function sessionMap(): Map<string, PaneTab> {
  const tabs = new Map<string, PaneTab>();
  for (const workspace of useWorkspaceListStore.getState().workspaces) {
    for (const pane of workspace.panes) {
      for (const tab of pane.tabs) tabs.set(tab.sessionId, tab);
    }
  }
  return tabs;
}

function activityTimes(sessionId: string): number[] {
  const state = usePaneMetadataStore.getState();
  const metadata = state.metadata[sessionId];
  return [
    state.lastLogAt[sessionId], metadata?.screenStatusAt, metadata?.agentStatusAt,
    state.volatileMetadata[sessionId]?.backendLastOutputAt,
    useSessionAttentionStore.getState().statusSignalsBySession[sessionId]?.lastOutputAt,
  ].map(time => typeof time === "number" && Number.isFinite(time) && time > 0 ? time : 0);
}

function currentEntry(entry: StallEntry): boolean {
  const { sessionId, activity } = entry;
  if (!stallApplies(entry.reason, useSessionAttentionStore.getState().seatBySession[sessionId])) return false;
  const times = activityTimes(sessionId);
  return activity ? times.every((time, index) => time === activity[index]) : Math.max(...times) <= entry.since;
}

function clearEntriesWithCurrentActivity(): void {
  const current = useStallStore.getState().entries;
  let changed = false;
  const next: Record<string, StallEntry> = {};
  for (const [sessionId, entry] of Object.entries(current)) {
    if (!currentEntry(entry)) {
      changed = true;
      continue;
    }
    next[sessionId] = entry;
  }
  if (changed) useStallStore.getState().replaceEntries(next);
}

export function connectStallStore(): () => void {
  const stopSharing = shareSilentSessions(windowLabel(), useStallStore);
  let intervalId: number | undefined;
  let disposed = false;
  let tickRunning = false;
  let roundRobinCursor = 0;
  const screenObservations = new Map<string, ScreenObservation>();
  // The activity each session was last seen with, and when in awake time its quiet began.
  let quiet = new Map<string, { times: readonly number[]; from: number }>();
  // Awake time of the last check. No more quiet than the time since then can be counted
  // for activity first seen now, so this begins when the watch begins, shown or not.
  let checkedAt: number | undefined;
  const watching = readAwake().then(({ at }) => { checkedAt = at; }, () => {});

  const tick = async (): Promise<void> => {
    if (disposed || tickRunning) return;
    // A visible peer can be displaying a row owned by a minimized window.
    if (document.visibilityState !== "visible" && !Object.values(useSessionAttentionStore.getState().seatBySession)
      .some(seat => seat.kind === "working")) return;
    tickRunning = true;
    try {
      await watching;
      const { at, sleeps } = await readAwake();
      const refresh = sleeps !== useStallStore.getState().sleeps;
      let processMetadata: PtyMetadataSnapshot;
      try {
        processMetadata = await getPtyMetadataSnapshot();
      } catch {
        // A missing snapshot is not evidence that the terminal or its draft disappeared.
        return;
      }
      if (disposed) return;

      const { seatBySession, statusSignalsBySession } = useSessionAttentionStore.getState();
      const unwatched = Math.max(0, at - (checkedAt ?? at));
      checkedAt = at;
      const seen = new Map<string, { times: readonly number[]; from: number }>();
      const timed = [...sessionMap().values()].map(({ sessionId, type }) => {
        const snapshot = processMetadata[sessionId];
        const reason = processStatusReasonForTab(type, snapshot, true);
        const times = activityTimes(sessionId);
        const output = snapshot?.last_output_at;
        times.push(typeof output === "number" && Number.isFinite(output) && output > 0 ? output : 0);
        const known = quiet.get(sessionId);
        // Compare each source independently, even when a newer write has a smaller timestamp.
        const changes = times.filter((time, index) => time !== known?.times[index]);
        const written = Math.max(0, ...changes);
        const from = known && !changes.length ? known.from
          : at - Math.min(Math.max(0, Date.now() - written), unwatched);
        if (changes.length) screenObservations.delete(sessionId);
        seen.set(sessionId, { times, from });
        return {
          sessionId, type, seat: seatBySession[sessionId], quietMs: at - from,
          lastLogAt: times[0], screenStatusAt: times[1], agentStatusAt: times[2],
          lastOutputAt: Math.max(...times.slice(3)),
          processStatusReason: reason,
          hasLivePty: reason !== "no_live_pty_session",
          hasTerminalBuffer: hasTerminalBuffer(sessionId),
          processActivity: statusSignalsBySession[sessionId]?.activity ?? "unknown",
        } satisfies StallStageOneSession;
      });
      for (const id of screenObservations.keys()) if (!seen.has(id)) screenObservations.delete(id);
      quiet = seen;
      const candidates = selectStallCandidates(timed, Date.now());
      // After a sleep every screen is read again at once, so nothing judged before it stays.
      const selected = !refresh
        ? stageTwoSlice(candidates, roundRobinCursor)
        : candidates.filter((candidate) => !candidate.ptyDead);
      const tailCandidateCount = candidates.filter((candidate) => !candidate.ptyDead).length;
      if (tailCandidateCount > STALL_STAGE_TWO_LIMIT) {
        roundRobinCursor = (roundRobinCursor + STALL_STAGE_TWO_LIMIT) % tailCandidateCount;
      } else {
        roundRobinCursor = 0;
      }

      const selectedIds = new Set(selected.map((candidate) => candidate.sessionId));
      const previous = useStallStore.getState().entries;
      const next: Record<string, StallEntry> = {};
      for (const candidate of candidates) {
        if (candidate.ptyDead) {
          const entry = classifyStallCandidate(candidate, []);
          if (entry) next[candidate.sessionId] = entry;
        } else if (!selectedIds.has(candidate.sessionId) && previous[candidate.sessionId]) {
          next[candidate.sessionId] = previous[candidate.sessionId];
        }
      }
      let failed = false;
      const observations = new Map<string, ScreenObservation>();
      const confirmed = await Promise.all(selected.map(async (candidate) => {
        try {
          const [tail, scrollback] = await Promise.all([
            readTail(candidate.sessionId, TAB_SWEEP_TAIL_LINES),
            getSessionScrollback(candidate.sessionId),
          ]);
          const lines = new TextDecoder().decode(scrollback.data).split(/\r?\n/u);
          let semanticFingerprint: string | null = null;
          try {
            semanticFingerprint = await fingerprintDormancySemanticState(lines);
          } catch {
            semanticFingerprint = null;
          }
          const prior = screenObservations.get(candidate.sessionId);
          // The first read comes after the quiet interval, not at its beginning.
          const initial = seen.get(candidate.sessionId)?.from ?? at;
          const observation = observeScreenActivity(prior, scrollback.endOffset, semanticFingerprint, prior ? at : initial);
          observations.set(candidate.sessionId, observation);
          return classifyStallCandidate(candidate, tail, observation.screenAdvanced, at - observation.lastActivityAt);
        } catch {
          failed = true;
          const old = previous[candidate.sessionId];
          return old ? { ...old, unreadable: true } : null;
        }
      }));
      if (disposed || (refresh && failed)) return;
      if ((await readAwake()).sleeps !== sleeps || disposed) return;
      for (const [id, observation] of observations) screenObservations.set(id, observation);
      for (const entry of confirmed) {
        if (entry) next[entry.sessionId] = entry;
      }
      for (const [id, entry] of Object.entries(next)) {
        const observed = entry.activity ? entry : { ...entry, activity: seen.get(id)?.times };
        if (currentEntry(observed)) next[id] = observed;
        else delete next[id];
      }
      useStallStore.setState({ entries: next, sleeps });
    } catch (error) {
      console.warn("[stall] Detection tick failed", error);
    } finally {
      tickRunning = false;
    }
  };

  const stopInterval = (): void => {
    if (intervalId !== undefined) window.clearInterval(intervalId);
    intervalId = undefined;
  };
  const startInterval = (): void => {
    stopInterval();
    void tick();
    intervalId = window.setInterval(() => void tick(), STALL_CHECK_INTERVAL_MS);
  };
  const onVisibilityChange = (): void => startInterval();
  const unsubscribeMetadata = usePaneMetadataStore.subscribe(clearEntriesWithCurrentActivity);
  const unsubscribeAttention = useSessionAttentionStore.subscribe(clearEntriesWithCurrentActivity);

  document.addEventListener("visibilitychange", onVisibilityChange);
  startInterval();
  return () => {
    disposed = true;
    stopInterval();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    unsubscribeMetadata();
    unsubscribeAttention();
    stopSharing();
    useStallStore.getState().replaceEntries({});
  };
}
