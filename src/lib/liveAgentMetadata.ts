import { listen } from "@tauri-apps/api/event";
import { codexRestoreNoticeEpoch, invalidateCodexRestoreNotice, publishCodexRestoreNoticeEpoch, ptyExitConfirmed } from "./codexRestoreLifecycle";
import { getPtyMetadataSnapshot, onPtyExit, type PtyMetadata } from "./ipc";
import { cliHasExited, cliHasStarted, usePaneMetadataStore } from "../stores/paneMetadataStore";
import { useSessionAttentionStore } from "../stores/sessionAttentionStore";
import { agentSessionIdentityKey, useWorkspaceListStore } from "../stores/workspaceListStore";
import { confirmAgentSessionClear } from "./agentSessionClearGuard";
import { isShellProcess } from "./notificationStatus";
import { connectAgentResumeOwnerNavigation } from "./agentResumeOwner";
import { normalizeDisplayAgentKind } from "./agentDisplayKind";
import { isHeldDormantSession, startDormantTearoutSession } from "./tearout/sessionAttachment";
import type { AgentSessionKind, PaneTab } from "../types";

// An in-flight snapshot must never replace a newer monitor or exit observation.
const liveRevisions = new Map<string, number>();
function currentOwner(meta: PtyMetadata): boolean {
  if (ptyExitConfirmed(meta.session_id, meta.session_epoch)) return false;
  const owner = codexRestoreNoticeEpoch(meta.session_id);
  return owner === undefined || (owner !== null && owner === meta.session_epoch);
}
function setLiveObservation(sessionId: string, kind: string | null, alive: boolean, meta?: PtyMetadata, requestedAt = Date.now()): void {
  if (meta && !currentOwner(meta)) return;
  if (meta?.session_epoch !== undefined && codexRestoreNoticeEpoch(sessionId) === undefined) publishCodexRestoreNoticeEpoch(sessionId, meta.session_epoch);
  liveRevisions.set(sessionId, (liveRevisions.get(sessionId) ?? 0) + 1);
  const status = useSessionAttentionStore.getState().attentionBySession[sessionId];
  usePaneMetadataStore.getState().setLiveAgent(sessionId, kind, alive, {
    turnStartedAt: meta?.session_epoch !== undefined && status?.sessionEpoch === meta.session_epoch
      ? status.seat?.turn_started_at ?? undefined : undefined,
    observedAt: meta?.observed_at ?? requestedAt,
    agentSessionId: meta?.agent_session_trusted === false ? undefined : meta?.agent_session_id ?? meta?.claude_session_id,
    startedAt: meta?.agent_started_at ?? undefined,
  });
}

export function ownedTerminalSessions(): Set<string> {
  return new Set(useWorkspaceListStore.getState().workspaces.flatMap(workspace =>
    workspace.panes.flatMap(pane => pane.tabs
      .filter(tab => tab.type === undefined || tab.type === "terminal")
      .map(tab => tab.sessionId))));
}

export async function hydrateLiveAgents(
  sessionIds: Iterable<string>,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const before = new Map(Array.from(sessionIds, id => [id, liveRevisions.get(id) ?? 0]));
  const requestedAt = Date.now();
  const snapshot = await getPtyMetadataSnapshot();
  if (!isCurrent()) return;
  const owned = ownedTerminalSessions();
  for (const [id, revision] of before) {
    if (!owned.has(id) || revision !== (liveRevisions.get(id) ?? 0)) continue;
    const meta = snapshot[id];
    if (meta && !currentOwner(meta)) continue;
    if (meta && !meta.process_name && !normalizeDisplayAgentKind(meta.live_agent_kind)) {
      usePaneMetadataStore.getState().setVolatileMetadata(id, { ptyAlive: true, liveAgentObservationKnown: false });
    } else setLiveObservation(id, meta?.live_agent_kind ?? null, meta !== undefined, meta, requestedAt);
  }
}

/** One startup snapshot and one coalesced snapshot per adoption of new sessions.
 * Watching ownership also covers native tearout/dock without changing its protocol.
 */
export function connectLiveAgentHydration(loaded: Promise<unknown>): () => void {
  const stopOwnerNavigation = connectAgentResumeOwnerNavigation();
  let alive = true;
  let ready = false;
  let queued = false;
  let owned = new Set<string>();
  const pending = new Set<string>();
  const lifecycleStops: Array<() => void> = [];
  const adoptOwner = (id: string, epoch: number | null): void => {
    if (!alive || !ownedTerminalSessions().has(id)) return;
    publishCodexRestoreNoticeEpoch(id, epoch);
    liveRevisions.set(id, (liveRevisions.get(id) ?? 0) + 1);
    const ended = ptyExitConfirmed(id, epoch);
    // Keep a reattached row at "exited" until the monitor's next observation.
    const liveAgentSeen = !ended && cliHasExited(id) ? true : undefined;
    usePaneMetadataStore.setState(state => ({ volatileMetadata: { ...state.volatileMetadata,
      [id]: { liveAgentKind: null, ptyAlive: epoch !== null && !ended, liveAgentObservationKnown: ended, liveAgentSeen } } }));
    // Something else started a session that a rearrangement keeps behind its button.
    if (epoch !== null && !ended && isHeldDormantSession(id)) startDormantTearoutSession(id);
  };
  const lifecycleReady = Promise.all([
    listen<{ session_id: string }>("codex-restore-invalidated", event => {
      invalidateCodexRestoreNotice(event.payload.session_id); adoptOwner(event.payload.session_id, null);
    }),
    listen<{ session_id: string; session_epoch: number | null }>("codex-restore-published", event => adoptOwner(event.payload.session_id, event.payload.session_epoch)),
  ]).then(stops => { if (alive) lifecycleStops.push(...stops); else stops.forEach(stop => stop()); }).catch(() => {});
  const exits = new Map<string, () => void>();
  const exitRegistrations = new Map<string, object>();
  const schedule = (): void => {
    if (!ready || queued || pending.size === 0) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!alive) return;
      const ids = new Set(pending);
      pending.clear();
      void hydrateLiveAgents(ids, () => alive).catch(error =>
        console.warn("[marks] Failed to hydrate live PTY metadata:", error));
    });
  };
  const reconcile = (): void => {
    const next = ownedTerminalSessions();
    for (const id of owned) {
      if (!next.has(id)) {
        exits.get(id)?.();
        exits.delete(id);
        exitRegistrations.delete(id);
        pending.delete(id);
        // Invalidate snapshots from before removal, including a same-id re-adoption.
        liveRevisions.set(id, (liveRevisions.get(id) ?? 0) + 1);
      }
    }
    for (const id of next) {
      if (owned.has(id)) continue;
      pending.add(id);
      const registration = {};
      exitRegistrations.set(id, registration);
      void onPtyExit(id, () => {
        if (alive && exitRegistrations.get(id) === registration) setLiveObservation(id, null, false);
      }).then(unlisten => {
        if (alive && exitRegistrations.get(id) === registration) exits.set(id, unlisten);
        else unlisten();
      }).catch(error => console.warn("[marks] Failed to listen for PTY exit:", error));
    }
    owned = next;
    schedule();
  };
  const unsubscribe = useWorkspaceListStore.subscribe(reconcile);
  reconcile();
  void Promise.all([loaded, lifecycleReady]).then(() => { ready = true; schedule(); });
  return () => {
    alive = false;
    stopOwnerNavigation();
    lifecycleStops.forEach(stop => stop());
    unsubscribe();
    for (const unlisten of exits.values()) unlisten();
    exits.clear();
    exitRegistrations.clear();
  };
}

/** An agent's tool can be the foreground process, so a shell there does not mean the pane is at its prompt. */
export function paneProcessIsShell(meta: PtyMetadata): boolean | undefined {
  if (meta.agent_active === true || normalizeDisplayAgentKind(meta.live_agent_kind) !== null) return false;
  return isShellProcess(meta.process_name ?? undefined);
}

// The terminal agy was last seen running in, as session id to PTY epoch.
const agyTerminals = new Map<string, number | undefined>();

/** An old notice must not erase the mark of a new Gemini session in the same tab. */
export function clearRestoredAgyMark(tab: PaneTab): void {
  if (tab.lastProcess !== "agy" || tab.agentSessionId || tab.claudeSessionId) return;
  const live = usePaneMetadataStore.getState().volatileMetadata[tab.sessionId];
  if (agyTerminals.has(tab.sessionId) || normalizeDisplayAgentKind(live?.liveAgentKind) === "antigravity") return;
  useWorkspaceListStore.getState().setTabLastProcess(tab.sessionId, undefined);
}

// A crash can return to the shell while the saved ID still owns an interrupted reply.
export function keepConversationOnShellReturn(sessionId: string): boolean {
  return usePaneMetadataStore.getState().metadata[sessionId]?.agentStatus === "waiting"
    || useSessionAttentionStore.getState().seatBySession[sessionId]?.kind === "cut";
}

/**
 * Whether the conversation saved on this tab is no longer the one to resume.
 * That is so once a completed CLI has left a plain shell, or the pane has stayed on an agent
 * that has no resume of its own. An agy tab keeps a mark, so a restart can
 * still say what was running there. A shell removes that mark only where agy
 * was seen: a restored tab starts as a shell or the launcher menu.
 */
export function observeSavedConversation(meta: PtyMetadata, processIsShell: boolean | undefined, agentActive: boolean): boolean {
  const liveKind = normalizeDisplayAgentKind(meta.live_agent_kind);
  const replaced = liveKind === "antigravity" || liveKind === "hermes" || liveKind === "omp";
  const cleared = confirmAgentSessionClear(meta.session_id,
    replaced || processIsShell, !replaced && agentActive, !replaced && keepConversationOnShellReturn(meta.session_id),
    meta.observed_at ?? undefined, cliHasStarted(meta.session_id));
  const agyLeft = cleared && agyTerminals.has(meta.session_id)
    && agyTerminals.get(meta.session_id) === meta.session_epoch;
  if (liveKind === "antigravity") {
    agyTerminals.set(meta.session_id, meta.session_epoch);
    useWorkspaceListStore.getState().setTabLastProcess(meta.session_id, "agy");
  } else if (liveKind !== null || agyLeft) {
    agyTerminals.delete(meta.session_id);
    useWorkspaceListStore.getState().setTabLastProcess(meta.session_id, undefined);
  }
  return cleared;
}

/** The next launch must not find this conversation on a tab whose CLI has left it. */
export function forgetSavedConversation(sessionId: string): void {
  const metadata = usePaneMetadataStore.getState();
  metadata.clearAgentSessionId(sessionId);
  metadata.clearClaudeSessionId(sessionId);
  // Also clear the persisted Pane/Tab fields so the next save doesn't
  // ressurect a stale agent session for a pane that's now back in shell.
  useWorkspaceListStore.getState().setPaneAgentSessionFromMetadata(sessionId, null, "confirmed-exit");
}

export function applyPtyMetadata(meta: PtyMetadata): void {
  if (!currentOwner(meta)) return;
  const liveKind = normalizeDisplayAgentKind(meta.live_agent_kind);
  const agentActive = meta.agent_active === true || liveKind !== null;
  const processIsShell = paneProcessIsShell(meta);
  if (!meta.process_name && !liveKind && meta.live_agent_kind !== undefined) {
    liveRevisions.set(meta.session_id, (liveRevisions.get(meta.session_id) ?? 0) + 1);
    usePaneMetadataStore.getState().setVolatileMetadata(meta.session_id, { ptyAlive: true, liveAgentObservationKnown: false });
  } else setLiveObservation(meta.session_id, meta.live_agent_kind ?? null, true, meta);
  // Display identity never depends on winning a persistence/session-id claim.
  const resumeActive = meta.agent_session_trusted !== false && agentActive && (meta.agent_kind === "claude" || meta.agent_kind === "claude-codex"
    || meta.agent_kind === "codex" || meta.agent_kind === "grok")
    && (meta.live_agent_kind === undefined || liveKind === meta.agent_kind
      || (meta.agent_session_trusted === true && meta.agent_kind === "claude-codex" && liveKind === "claude"));
  const paneMetadataStore = usePaneMetadataStore.getState();
  const workspaceListStore = useWorkspaceListStore.getState();
  if (observeSavedConversation(meta, processIsShell, agentActive)) forgetSavedConversation(meta.session_id);
  const sessionPayload = resumeActive && (meta.claude_session_id || meta.agent_session_id)
    ? {
        claudeSessionId: meta.claude_session_id ?? undefined,
        agentKind: (meta.agent_kind as AgentSessionKind | undefined) ?? undefined,
        agentSessionId: meta.agent_session_id ?? undefined,
      }
    : null;
  const sessionClaim = sessionPayload
    ? workspaceListStore.setPaneAgentSessionFromMetadata(meta.session_id, sessionPayload)
    : null;
  const sessionClaimAccepted = sessionClaim?.accepted ?? true;
  if (sessionClaim?.conflict) {
    const currentMeta = paneMetadataStore.metadata[meta.session_id];
    const currentMetaKey = agentSessionIdentityKey(
      currentMeta?.agentKind,
      currentMeta?.agentSessionId,
      currentMeta?.claudeSessionId,
    );
    if (currentMetaKey === sessionClaim.conflict.key) {
      paneMetadataStore.clearAgentSessionId(meta.session_id);
      paneMetadataStore.clearClaudeSessionId(meta.session_id);
    }
  }
  paneMetadataStore.setMetadata(meta.session_id, {
    cwd: meta.cwd || undefined,
    gitBranch: meta.git_branch,
    processIsShell,
    backendProcessStatus: meta.process_status,
    claudeSessionId: sessionClaimAccepted && resumeActive ? meta.claude_session_id ?? undefined : undefined,
    agentKind: sessionClaimAccepted && resumeActive ? meta.agent_kind ?? undefined : undefined,
    agentSessionId: sessionClaimAccepted && resumeActive ? meta.agent_session_id ?? undefined : undefined,
  });
  paneMetadataStore.setVolatileMetadata(meta.session_id, {
    processTitle: meta.process_name ?? undefined,
    backendLastOutputAt: meta.last_output_at,
  });
  // The workspace claim is intentionally applied before pane metadata.
  // Otherwise a rejected duplicate can re-enter persistence via toConfig's
  // paneMetadataStore fallback.
}
