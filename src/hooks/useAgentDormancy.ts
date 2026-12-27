import { useEffect, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { liveWindowLabels } from "../lib/liveWindows";
import { windowLabel } from "../lib/windowContext";
import { isPreparingLayoutQuit } from "../lib/layoutQuit";
import { tearoutOperationBusy } from "../lib/tearout/operation";
import {
  AGENT_DORMANCY_SETTINGS_EVENT,
  AGENT_DORMANT_SWEEP_INTERVAL_MS,
  DORMANCY_HISTORY_SCAN_LINES,
  clearSessionFrontendActivity,
  dormancyPressureModeOf,
  dormancyPressureStage,
  dormancyWork,
  recordSessionDormancy,
  sessionDormant,
  clearSessionDormancy,
  classifyDormancyNotifications,
  countDormancySeats,
  evaluateDormancy,
  fingerprintDormancySemanticState,
  getSessionFrontendActivity,
  markSessionFrontendActivity,
  hasBlockingDormancyAttention,
  hasWorkingScreenEvidence,
  isEffectivelyWorking,
  observeDormancyActivity,
  readDormantThresholdMs,
  resolveDormantResumeIdentity,
  resolveRenderedTabId,
  type DormancyObservation,
  type DormantSessionCandidate,
  type DormancyPressureSample,
} from "../lib/agentDormancy";
import { resetShellObservation } from "../lib/agentSessionClearGuard";
import {
  getPtyMetadataSnapshot,
  getAgentDormancyWork,
  getAvailableMemoryMiB,
  getWindowFragments,
  saveAgentDormancyRecord,
  getSessionScrollback,
  killSession,
  type WindowFragment,
  type PtyMetadataSnapshot,
  type DormancyRecordReceipt,
} from "../lib/ipc";
import { sessionsWithUnsentDrafts } from "../lib/paneCloseImpact";
import { hasBackgroundCommands } from "../lib/workingIndicators";
import { usePaneMetadataStore } from "../stores/paneMetadataStore";
import { useSavepointDragStore } from "../stores/savepointDragStore";
import { useSessionAttentionStore } from "../stores/sessionAttentionStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import { useComposerStore } from "../stores/composerStore";
import { listenForDormancyChecks, peerDormancyJobs, withDormancyStop, type DormancyJob } from "../lib/dormancyWindows";
import {
  canonicalFragmentTabs, childHoldsParent, DELEGATION_QUERY_TIMEOUT_MS, delegationReadWithTimeout,
  DelegationTimeoutError, hasPendingDelegation, type DelegatedTab,
} from "../components/dashboard/delegationModel";
import { getHeadlessBufferLines } from "../components/terminal/headlessBuffer";
import { evictTerminalCache, liveTerms } from "../components/terminal/terminalCache";
import { useSettingsStore } from "../stores/settingsStore";
import { useAskQuestionStore } from "../stores/askQuestionStore";
import { useToastStore } from "../stores/toastStore";
import { getTabDisplayLabel } from "../lib/tabDisplayLabel";
import { hasFallbackQuestion, hasQueuedSessionInput, openTabSweepInDashboard } from "../components/layout/tabSweep";
import { isDetachedDashboardHost } from "../lib/dashboardHost";
import { AGENT_DORMANCY_REVIEW_EVENT, matchesDormancyApproval, useAgentDormancyStore, type AgentDormancyProposal } from "../stores/agentDormancyStore";
import { shownName } from "../lib/autoNameOwnership";

const peerDrafts = new Map<string, Set<string>>();
export const PEER_DRAFT_EVENT = "mycmux://draft-changed";

async function forgetClosedWindowDrafts(): Promise<void> {
  if (!peerDrafts.size) return;
  const before = new Map(peerDrafts);
  const open = new Set(await delegationReadWithTimeout(liveWindowLabels()));
  if (!open.has(windowLabel())) return;
  for (const [label, drafts] of before) {
    // A new draft may arrive while the window list is in flight.
    if (label && !open.has(label) && peerDrafts.get(label) === drafts) peerDrafts.delete(label);
  }
}

/**
 * A reply box can write to a tab of another window, and the window that would stop that tab
 * cannot see the box. So it is told that the tab was written to; the text stays here.
 */
function connectPeerDrafts(): () => void {
  const stopSending = useComposerStore.subscribe((state, previous) => {
    if (state.draftRevisionBySession === previous.draftRevisionBySession
      && state.dashboardImagesBySession === previous.dashboardImagesBySession
      && state.pendingBySession === previous.pendingBySession && state.paneSendsBySession === previous.paneSendsBySession
      && state.mentionTokensBySession === previous.mentionTokensBySession) return;
    const changed = (now: Record<string, unknown>, before: Record<string, unknown>) =>
      Object.keys({ ...before, ...now }).filter((id) => now[id] !== before[id]);
    const written = [
      ...changed(state.draftRevisionBySession, previous.draftRevisionBySession),
      ...changed(state.dashboardImagesBySession, previous.dashboardImagesBySession),
      ...changed(state.pendingBySession, previous.pendingBySession),
      ...changed(state.paneSendsBySession, previous.paneSendsBySession),
      ...changed(state.mentionTokensBySession, previous.mentionTokensBySession),
    ];
    if (!written.length) return;
    const own = new Set(useWorkspaceListStore.getState().workspaces.flatMap((workspace) =>
      workspace.panes.flatMap((pane) => pane.tabs.map((tab) => tab.sessionId))));
    for (const sessionId of new Set(written)) {
      if (!own.has(sessionId)) {
        const hasDraft = sessionsWithUnsentDrafts([sessionId], state).length > 0;
        void emit(PEER_DRAFT_EVENT, { windowLabel: windowLabel(), sessionId, hasDraft }).catch(() => {});
      }
    }
  });
  const listening = listen<{ windowLabel?: string; sessionId: string; hasDraft?: boolean }>(PEER_DRAFT_EVENT, ({ payload }) => {
    markSessionFrontendActivity(payload.sessionId);
    const label = payload.windowLabel ?? "";
    const drafts = new Set(peerDrafts.get(label));
    if (payload.hasDraft) drafts.add(payload.sessionId);
    else drafts.delete(payload.sessionId);
    if (drafts.size) peerDrafts.set(label, drafts);
    else peerDrafts.delete(label);
  });
  listening.catch((error) => console.warn("[mycmux] could not hear other windows' reply boxes", error));
  return () => {
    stopSending();
    void listening.then((stop) => stop(), () => {});
  };
}

interface RuntimeDormancyTarget {
  sessionId: string;
  candidate: DormantSessionCandidate;
}

function collectRuntimeTargets(
  ptyMetadata: PtyMetadataSnapshot,
  thresholdMs: number,
): RuntimeDormancyTarget[] {
  const { activeWorkspaceId, workspaces } = useWorkspaceListStore.getState();
  const effectiveActiveWorkspaceId = workspaces.some((workspace) => workspace.id === activeWorkspaceId)
    ? activeWorkspaceId
    : workspaces[0]?.id ?? null;
  const dragSourceWorkspaceId = useSavepointDragStore.getState().item?.sourceWorkspaceId ?? null;
  const paneMetadata = usePaneMetadataStore.getState().metadata;
  const { seatBySession } = useSessionAttentionStore.getState();
  const targets = new Map<string, RuntimeDormancyTarget>();

  for (const workspace of workspaces) {
    for (const pane of workspace.panes) {
      const renderedTabId = resolveRenderedTabId(pane);
      for (const tab of pane.tabs) {
        if (tab.type !== undefined && tab.type !== "terminal") continue;
        const identity = resolveDormantResumeIdentity(tab);
        const metadata = ptyMetadata[tab.sessionId];
        if (!identity || !metadata?.agent_active || sessionDormant(tab.sessionId, identity.resumeSessionId)) continue;
        if ((metadata.agent_kind && metadata.agent_kind !== identity.agentKind)
          || (metadata.agent_session_id && metadata.agent_session_id !== identity.resumeSessionId)) continue;
        const mounted = liveTerms.has(tab.sessionId);
        const tabMetadata = paneMetadata[tab.sessionId];
        const visible = (
          workspace.id === effectiveActiveWorkspaceId
          || workspace.id === dragSourceWorkspaceId
        ) && tab.id === renderedTabId;
        const seat = seatBySession[tab.sessionId] ?? null;
        const question = useAskQuestionStore.getState().bySession[tab.sessionId];
        const notificationState = classifyDormancyNotifications({
          unseenCompletion: Boolean(seat?.unread),
          notificationCount: tabMetadata?.notificationCount ?? 0,
          waiting: Boolean(seat?.ask),
          hasQuestion: hasFallbackQuestion(seat, question),
        });
        const hasAttention = notificationState !== "none";
        const existing = targets.get(tab.sessionId);
        if (existing) {
          existing.candidate.visible ||= visible;
          existing.candidate.mounted ||= mounted;
          existing.candidate.hasAttention ||= hasAttention;
          if (notificationState === "blocking" || (notificationState === "completion_only" && existing.candidate.notificationState !== "blocking")) {
            existing.candidate.notificationState = notificationState;
          }
          continue;
        }
        targets.set(tab.sessionId, {
          sessionId: tab.sessionId,
          candidate: {
            agentKind: identity.agentKind,
            resumeSessionId: identity.resumeSessionId,
            visible,
            mounted,
            processStatus: metadata.process_status ?? null,
            processName: metadata.process_name ?? null,
            processStatusAt: metadata.process_status_at ?? null,
            seat,
            hasDraft: sessionsWithUnsentDrafts([tab.sessionId], useComposerStore.getState()).length > 0
              || Array.from(peerDrafts.values()).some((drafts) => drafts.has(tab.sessionId)),
            hasAttention,
            screenWorking: false,
            lastActivityAt: 0,
            thresholdMs,
            notificationState,
            allowUnreadCompletion: useSettingsStore.getState().dormancyAllowUnreadCompletion,
          },
        });
      }
    }
  }

  return Array.from(targets.values());
}

function findRuntimeTarget(
  sessionId: string,
  ptyMetadata: PtyMetadataSnapshot,
  thresholdMs: number,
): RuntimeDormancyTarget | null {
  return collectRuntimeTargets(ptyMetadata, thresholdMs)
    .find((target) => target.sessionId === sessionId) ?? null;
}

/** Every tab any window shows, with the tab and conversation that asked for it. */
function delegatedTabs(fragments: readonly WindowFragment[]): DelegatedTab[] {
  const local = useWorkspaceListStore.getState().workspaces.flatMap((workspace) => workspace.panes.flatMap((pane) =>
    pane.tabs.map((tab) => ({ tabId: tab.id, sessionId: tab.sessionId, conversationId: tab.agentSessionId ?? tab.claudeSessionId,
      parentTabId: tab.delegatedByTabId, parentConversationId: tab.delegatedByAgentSessionId }))));
  return [...local, ...canonicalFragmentTabs(fragments).map((tab) => ({ tabId: tab.tab_id!, sessionId: tab.session_id,
    conversationId: tab.agent_session_id, parentTabId: tab.delegated_by_tab_id, parentConversationId: tab.delegated_by_agent_session_id }))];
}

function childActivity(target: RuntimeDormancyTarget, tabs: readonly DelegatedTab[], processes: PtyMetadataSnapshot) {
  const { seatBySession } = useSessionAttentionStore.getState();
  let endedAt = 0;
  const holds = ({ sessionId }: DelegatedTab): boolean => {
    if (!sessionId) return false;
    const seat = seatBySession[sessionId];
    // A complete child turn can fit between two sweeps.
    endedAt = Math.max(endedAt, seat?.turn_ended_at ?? (seat?.kind === "ended" ? seat.since : null) ?? 0);
    return Boolean(processes[sessionId] && childHoldsParent(seat, Date.now()));
  };
  const held = tabs.some((tab) => tab.sessionId === target.sessionId
    && hasPendingDelegation({ tabId: tab.tabId, conversationId: target.candidate.resumeSessionId }, tabs, holds));
  return { held, endedAt };
}

function ownedElsewhere(sessionId: string, fragments: readonly WindowFragment[]): boolean {
  return fragments.some(fragment => (fragment.pending || fragment.window_label !== windowLabel())
    && fragment.workspaces.some(workspace => workspace.panes.some(pane =>
      pane.session_id === sessionId || pane.tabs?.some(tab => tab.session_id === sessionId))));
}

async function observeRuntimeTarget(
  target: RuntimeDormancyTarget,
  snapshot: Awaited<ReturnType<typeof getSessionScrollback>>,
  requestedAt: number,
  previous: DormancyObservation | undefined,
  now: number,
): Promise<{ candidate: DormantSessionCandidate; observation: DormancyObservation }> {
  const lines = await getHeadlessBufferLines(
    target.sessionId,
    snapshot,
    DORMANCY_HISTORY_SCAN_LINES,
    requestedAt,
  );
  const semanticFingerprint = await fingerprintDormancySemanticState(lines);
  const observation = observeDormancyActivity(
    previous,
    snapshot.endOffset,
    target.candidate.processStatusAt,
    semanticFingerprint,
    getSessionFrontendActivity(target.sessionId),
    now,
  );
  return {
    observation,
    candidate: {
      ...target.candidate,
      screenWorking: hasWorkingScreenEvidence(lines) || await hasQueuedSessionInput(target.sessionId, lines)
        || (hasBackgroundCommands(lines) && now - observation.lastActivityAt < 6 * 60 * 60_000),
      lastActivityAt: observation.lastActivityAt,
    },
  };
}

export function useAgentDormancy(ready: boolean, leader = true): void {
  const [thresholdMs, setThresholdMs] = useState(readDormantThresholdMs);
  const pressureSettings = useSettingsStore((state) => state.dormancyPressureSettings);
  const pressureMode = useSettingsStore((state) => state.dormancyPressureMode);
  const allowCompletion = useSettingsStore((state) => state.dormancyAllowUnreadCompletion);

  // In every window: the one that writes need not be the one that stops tabs.
  useEffect(connectPeerDrafts, []);

  useEffect(() => {
    const refreshThreshold = (): void => setThresholdMs(readDormantThresholdMs());
    window.addEventListener(AGENT_DORMANCY_SETTINGS_EVENT, refreshThreshold);
    window.addEventListener("storage", refreshThreshold);
    return () => {
      window.removeEventListener(AGENT_DORMANCY_SETTINGS_EVENT, refreshThreshold);
      window.removeEventListener("storage", refreshThreshold);
    };
  }, []);

  useEffect(() => {
    if (!ready || thresholdMs === 0) return;

    const observations = new Map<string, DormancyObservation>();
    let cancelled = false;
    const mode = dormancyPressureModeOf(pressureMode, pressureSettings.enabled);
    const auto = mode === "auto";
    const unavailable = (fragments: readonly WindowFragment[]) => {
      const label = windowLabel();
      return cancelled || tearoutOperationBusy() || isPreparingLayoutQuit()
        || fragments.some(f => f.window_label === label && f.pending)
        || (!leader && !fragments.some(f => f.window_label === label));
    };

    const collect = async (fragments: WindowFragment[], ptyMetadata: PtyMetadataSnapshot): Promise<DormancyJob[]> => {
      if (unavailable(fragments)) {
        // A moving owner has not ruled out its pending approvals.
        if (!leader) throw new Error("Dormancy observation unavailable");
        return [];
      }
      const jobs: DormancyJob[] = [];
      const childTabs = delegatedTabs(fragments);
      const composedBefore = useComposerStore.getState();
      const targets = collectRuntimeTargets(ptyMetadata, thresholdMs);
      const retainedSessionIds = new Set(targets.map((target) => target.sessionId));
      for (const sessionId of observations.keys()) {
        if (!retainedSessionIds.has(sessionId)) observations.delete(sessionId);
      }

      for (const target of targets) {
        if (cancelled) return [];
        const child = childActivity(target, childTabs, ptyMetadata);
        if (
          target.candidate.visible
          || hasBlockingDormancyAttention(target.candidate)
          || target.candidate.hasDraft
          || (dormancyWork(target.candidate) === "held"
            && dormancyWork({ ...target.candidate, recordWork: "expired" }) === "held")
          || isEffectivelyWorking(target.candidate)
          || child.held || ownedElsewhere(target.sessionId, fragments)
        ) {
          observations.delete(target.sessionId);
          continue;
        }

        let snapshot;
        const snapshotRequestedAt = Date.now();
        try {
          snapshot = await getSessionScrollback(target.sessionId);
        } catch {
          observations.delete(target.sessionId);
          continue;
        }
        if (cancelled) return [];

        const now = Date.now();
        let observed: Awaited<ReturnType<typeof observeRuntimeTarget>>;
        try {
          observed = await observeRuntimeTarget(
            target,
            snapshot,
            snapshotRequestedAt,
            observations.get(target.sessionId),
            now,
          );
        } catch {
          observations.delete(target.sessionId);
          continue;
        }
        const { candidate, observation } = observed;
        observation.lastActivityAt = Math.max(observation.lastActivityAt, child.endedAt);
        candidate.lastActivityAt = observation.lastActivityAt;
        observations.set(target.sessionId, observation);
        if (candidate.lastActivityAt >= now) continue;
        const { sessionId } = target;
        const sessionEpoch = ptyMetadata[sessionId]?.session_epoch;
        const revision = composedBefore.draftRevisionBySession[sessionId];
        const images = composedBefore.dashboardImagesBySession[sessionId];
        const run: DormancyJob["run"] = async ({ sample, approval, mode: requestedMode }, expiresAt = Infinity) => {
          const invalid = (current: WindowFragment[]) => {
            const settings = useSettingsStore.getState();
            return unavailable(current) || Date.now() >= expiresAt || mode !== requestedMode
              || mode !== dormancyPressureModeOf(settings.dormancyPressureMode, settings.dormancyPressureSettings.enabled);
          };
          if (invalid(fragments)) return { unavailable: true };
          // A peer participates only in pressure relief or an explicit review.
          if (!leader && !approval) {
            const stage = dormancyPressureStage(sample, pressureSettings, mode);
            if (stage !== "pressure" && stage !== "severe") return;
          }
          let receipt: DormancyRecordReceipt | undefined;
          const approved = (candidate: DormantSessionCandidate, sessionId: string): boolean =>
            matchesDormancyApproval(approval, {
              sessionId, resumeSessionId: candidate.resumeSessionId!, agentKind: candidate.agentKind as "claude" | "codex",
              lastActivityAt: candidate.lastActivityAt, processStatusAt: candidate.processStatusAt,
              unknownWork: dormancyWork(candidate) === "unknown",
            });
          const decide = (candidate: DormantSessionCandidate, now: number, sessionId: string) =>
            // The idle wait was met when it was proposed: stopping others can end the memory
            // pressure, and an approved conversation must still stop. Every other guard applies.
            evaluateDormancy(approved(candidate, sessionId) ? { ...candidate, thresholdMs: Math.min(candidate.thresholdMs, 1) } : candidate,
              now, sample, pressureSettings, pressureMode, approved(candidate, sessionId));
          const actionFor = (candidate: DormantSessionCandidate, now: number, sessionId: string) => {
            const checked = decide({ ...candidate, completionTranscriptSaved: Boolean(receipt
              && receipt.agentKind === candidate.agentKind && receipt.agentSessionId === candidate.resumeSessionId
              && receipt.ptySessionId === sessionId && receipt.bytes > 0) }, now, sessionId);
            return checked.requiresConfirmation ? "none" : checked.action;
          };

          // Read records only for processes that have reached the idle threshold.
          const possible = decide({ ...candidate,
            recordWork: approval?.unknownWork ? "unknown" : "expired",
          }, now, target.sessionId);
          if (possible.action === "none") return;
          if (possible.action === "evictCache") {
            evictTerminalCache(target.sessionId);
            return;
          }
          let lateChange = false;
          const readWork = async () => {
            const read = getAgentDormancyWork(sessionId, candidate.agentKind as "claude" | "codex", candidate.resumeSessionId!);
            try {
              // Leave time for the owner's second read and reply, including an approved unknown.
              const budget = Math.min(DELEGATION_QUERY_TIMEOUT_MS, Math.max(0, (expiresAt - Date.now()) / 2));
              return await delegationReadWithTimeout(read, budget);
            } catch (error) {
              if (!(error instanceof DelegationTimeoutError)) throw error;
              // The first check can finish while the final check is still pending.
              void read.then(work => { if (work !== "unknown") lateChange = true; }, () => { lateChange = true; });
              return "unknown" as const;
            }
          };
          try {
            candidate.recordWork = await readWork();
          } catch {
            return;
          }
          if (invalid(fragments)) return { unavailable: true };
          if ((getSessionFrontendActivity(sessionId) ?? 0) > candidate.lastActivityAt) return;
          if (dormancyWork(candidate) === "held") {
            observations.delete(target.sessionId);
            return;
          }
          if (approval && !approved(candidate, target.sessionId)) return;
          target.candidate.recordWork = candidate.recordWork;
          const decision = decide(candidate, now, target.sessionId);
          if (decision.action === "none") return;
          const tabOwner = useWorkspaceListStore.getState().workspaces.flatMap((workspace) => workspace.panes.flatMap((pane) =>
            pane.tabs.filter((tab) => tab.sessionId === target.sessionId).map((tab) => ({ tab, workspace }))))[0];
          const proposal: AgentDormancyProposal = {
            sessionId: target.sessionId, resumeSessionId: candidate.resumeSessionId!,
            agentKind: candidate.agentKind as "claude" | "codex",
            label: tabOwner ? getTabDisplayLabel(tabOwner.tab) : target.sessionId,
            workspaceName: shownName(tabOwner?.workspace.name ?? ""), lastActivityAt: candidate.lastActivityAt,
            processStatusAt: candidate.processStatusAt, idleMinutes: Math.floor((now - candidate.lastActivityAt) / 60_000),
            stage: decision.stage, unknownWork: dormancyWork(candidate) === "unknown",
          };
          if (decision.requiresConfirmation) {
            const current = findRuntimeTarget(sessionId, ptyMetadata, thresholdMs);
            if (!current || current.candidate.resumeSessionId !== candidate.resumeSessionId
              || current.candidate.agentKind !== candidate.agentKind) return;
            const children = childActivity(current, delegatedTabs(fragments), ptyMetadata);
            const latest = { ...current.candidate, recordWork: candidate.recordWork,
              screenWorking: candidate.screenWorking, lastActivityAt: candidate.lastActivityAt };
            if (children.held || children.endedAt > candidate.lastActivityAt
              || !decide(latest, Date.now(), sessionId).requiresConfirmation) return;
            proposal.unknownWork = dormancyWork(latest) === "unknown";
            return { proposal };
          }
          if (decision.action === "saveTranscript") {
            try {
              receipt = proposal.unknownWork
                ? await saveAgentDormancyRecord(target.sessionId, proposal.agentKind, proposal.resumeSessionId, true)
                : await saveAgentDormancyRecord(target.sessionId, proposal.agentKind, proposal.resumeSessionId);
              if (cancelled) return;
            } catch (error) {
              if (!cancelled && String(error).includes("控えの保存先に十分な空き容量がないため")) {
                useToastStore.getState().pushToast("空きが少ないため、休止を見送りました。", "warning", undefined, undefined, undefined, "system");
              }
              console.warn("[mycmux] completed conversation could not be saved for dormancy", target.sessionId, error);
              return;
            }
          }

          let latestSnapshot;
          const latestRequestedAt = Date.now();
          try {
            latestSnapshot = await getSessionScrollback(target.sessionId);
          } catch {
            observations.delete(target.sessionId);
            return;
          }
          const recheckedAt = Date.now();
          let rechecked;
          try {
            rechecked = await observeRuntimeTarget(
              target,
              latestSnapshot,
              latestRequestedAt,
              observed.observation,
              recheckedAt,
            );
          } catch {
            observations.delete(target.sessionId);
            return;
          }
          observations.set(target.sessionId, rechecked.observation);
          if (actionFor(rechecked.candidate, recheckedAt, target.sessionId) === "none") return;

          let latestMetadata: PtyMetadataSnapshot;
          try {
            latestMetadata = await getPtyMetadataSnapshot();
          } catch {
            return;
          }
          const latestTarget = findRuntimeTarget(target.sessionId, latestMetadata, thresholdMs);
          if (!latestTarget || cancelled) {
            observations.delete(target.sessionId);
            return;
          }
          let finalSnapshot;
          const finalRequestedAt = Date.now();
          try {
            finalSnapshot = await getSessionScrollback(target.sessionId);
          } catch {
            observations.delete(target.sessionId);
            return;
          }
          const finalAt = Date.now();
          let finalObserved;
          try {
            finalObserved = await observeRuntimeTarget(
              latestTarget,
              finalSnapshot,
              finalRequestedAt,
              rechecked.observation,
              finalAt,
            );
          } catch {
            observations.delete(target.sessionId);
            return;
          }
          observations.set(target.sessionId, finalObserved.observation);
          if (finalObserved.candidate.screenWorking) return;

          let finalMetadata: PtyMetadataSnapshot;
          try {
            finalMetadata = await getPtyMetadataSnapshot();
          } catch {
            return;
          }
          const finalTarget = findRuntimeTarget(target.sessionId, finalMetadata, thresholdMs);
          if (!finalTarget || cancelled) {
            observations.delete(target.sessionId);
            return;
          }
          let killSnapshot;
          const killRequestedAt = Date.now();
          try {
            killSnapshot = await getSessionScrollback(target.sessionId);
          } catch {
            observations.delete(target.sessionId);
            return;
          }
          const killCheckedAt = Date.now();
          let killObserved;
          try {
            killObserved = await observeRuntimeTarget(
              finalTarget,
              killSnapshot,
              killRequestedAt,
              finalObserved.observation,
              killCheckedAt,
            );
          } catch {
            observations.delete(target.sessionId);
            return;
          }
          observations.set(target.sessionId, killObserved.observation);
          const killTarget = findRuntimeTarget(target.sessionId, finalMetadata, thresholdMs);
          if (!killTarget || cancelled) {
            observations.delete(target.sessionId);
            return;
          }
          const finalCandidate = {
            recordWork: candidate.recordWork,
            ...killObserved.candidate,
            ...killTarget.candidate,
            screenWorking: killObserved.candidate.screenWorking,
            lastActivityAt: killObserved.observation.lastActivityAt,
          };
          const action = actionFor(finalCandidate, killCheckedAt, target.sessionId);
          if (action === "none") {
            if (
              finalCandidate.visible
              || hasBlockingDormancyAttention(finalCandidate)
              || dormancyWork(finalCandidate) === "held"
              || finalCandidate.screenWorking
              || isEffectivelyWorking(finalCandidate)
            ) {
              observations.delete(target.sessionId);
            }
            return;
          }
          if (action === "evictCache") {
            evictTerminalCache(target.sessionId);
            return;
          }
          // Fetch the process and child lists after the potentially slow record check.
          let preKillMetadata: PtyMetadataSnapshot;
          let latestFragments: WindowFragment[];
          try {
            if (await readWork() !== candidate.recordWork) return;
            [preKillMetadata, latestFragments] = await Promise.all([
              getPtyMetadataSnapshot(), delegationReadWithTimeout(getWindowFragments()),
            ]);
          } catch {
            return;
          }
          if (!Array.isArray(latestFragments) || invalid(latestFragments)) return { unavailable: true };
          if (ownedElsewhere(sessionId, latestFragments)) return;
          const preKillTarget = findRuntimeTarget(target.sessionId, preKillMetadata, thresholdMs);
          const preKillCandidate = preKillTarget ? {
            ...finalCandidate,
            ...preKillTarget.candidate,
            screenWorking: finalCandidate.screenWorking,
            lastActivityAt: finalCandidate.lastActivityAt,
          } : null;
          if (
            !preKillCandidate
            || preKillCandidate.processStatusAt !== finalCandidate.processStatusAt
            || actionFor(preKillCandidate, Date.now(), target.sessionId) !== "kill"
          ) {
            observations.delete(target.sessionId);
            return;
          }
          const preKillRequestedAt = Date.now();
          let preKillObserved;
          try {
            const snapshot = await getSessionScrollback(target.sessionId);
            if (snapshot.endOffset !== killSnapshot.endOffset) {
              observations.delete(target.sessionId);
              return;
            }
            // A newer terminal frame can be visible even at the same output offset.
            preKillObserved = await observeRuntimeTarget(
              { sessionId: target.sessionId, candidate: preKillCandidate },
              snapshot, preKillRequestedAt, killObserved.observation, Date.now(),
            );
          } catch {
            observations.delete(target.sessionId);
            return;
          }
          if (
            preKillObserved.candidate.screenWorking
            || preKillObserved.observation.lastActivityAt !== preKillCandidate.lastActivityAt
            || (getSessionFrontendActivity(target.sessionId) ?? 0) > killCheckedAt
          ) {
            observations.delete(target.sessionId);
            return;
          }
          return withDormancyStop(async () => {
            // The final read can deliver new work or a workspace activation.
            // Recollect synchronous state after that last await before stopping.
            if (invalid(latestFragments)) return { unavailable: true } as const;
            const currentTarget = findRuntimeTarget(target.sessionId, preKillMetadata, thresholdMs);
            const currentCandidate = currentTarget ? { ...preKillCandidate, ...currentTarget.candidate,
              screenWorking: preKillCandidate.screenWorking, lastActivityAt: preKillCandidate.lastActivityAt } : null;
            if (
              lateChange
              || (getSessionFrontendActivity(sessionId) ?? 0) > preKillCandidate.lastActivityAt
              || !currentCandidate
              || currentCandidate.resumeSessionId !== proposal.resumeSessionId || currentCandidate.agentKind !== proposal.agentKind
              || preKillMetadata[target.sessionId]?.session_epoch !== sessionEpoch
              || (candidate.recordWork === "expired" && (currentCandidate.seat?.since !== candidate.seat?.since
                || currentCandidate.seat?.work.count !== candidate.seat?.work.count))
              || (approval && !approved(currentCandidate, target.sessionId))
              || actionFor(currentCandidate, Date.now(), target.sessionId) !== "kill"
              || liveTerms.has(target.sessionId)
            ) return;
            // Text written or attached in the reply box during these checks keeps the conversation.
            const composer = useComposerStore.getState();
            const children = childActivity(currentTarget!, delegatedTabs(latestFragments), preKillMetadata);
            if (
              composer.draftRevisionBySession[target.sessionId] !== revision
              || composer.dashboardImagesBySession[target.sessionId] !== images
              || children.held || children.endedAt > currentCandidate.lastActivityAt
            ) {
              observations.delete(target.sessionId);
              return;
            }

            if (currentCandidate.notificationState === "completion_only") {
              const state = useSessionAttentionStore.getState();
              const current = state.attentionBySession[target.sessionId];
              const tabIds = useWorkspaceListStore.getState().workspaces.flatMap((workspace) => workspace.panes.flatMap((pane) =>
                pane.tabs.filter((tab) => tab.sessionId === target.sessionId).map((tab) => tab.id)));
              if (!receipt || !state.preserveDormantCompletion(target.sessionId, tabIds, receipt,
                current?.attentionId ?? null)) {
                console.warn("[mycmux] unread completion could not be preserved; keeping the process", target.sessionId);
                return;
              }
            }

            try {
              recordSessionDormancy(target.sessionId, proposal.resumeSessionId);
            } catch {
              console.warn("[mycmux] could not retain the dormant tab marker");
              return;
            }
            resetShellObservation(target.sessionId);
            evictTerminalCache(target.sessionId);
            try {
              await killSession(target.sessionId);
            } catch (error) {
              clearSessionDormancy(target.sessionId);
              console.warn("[mycmux] agent dormancy kill failed", target.sessionId, error);
              return;
            }
            resetShellObservation(target.sessionId);
            observations.delete(target.sessionId);
            clearSessionFrontendActivity(target.sessionId);
            usePaneMetadataStore.getState().setMetadata(target.sessionId, {
              processIsShell: true,
            });
            return { stopped: proposal.label, automatic: auto && !approval
              && (decision.stage === "pressure" || decision.stage === "severe") };
          });
        };
        jobs.push({ sessionId, lastActivityAt: candidate.lastActivityAt, run });
      }
      return jobs;
    };

    if (!leader) {
      if (mode === "off") return;
      const listening = listenForDormancyChecks(async () => {
        const [fragments, metadata] = await Promise.all([
          delegationReadWithTimeout(getWindowFragments()), getPtyMetadataSnapshot(), forgetClosedWindowDrafts().catch(() => {}),
        ]);
        return collect(fragments, metadata);
      });
      listening.catch(error => console.warn("[mycmux] dormancy owner unavailable", error));
      return () => {
        cancelled = true;
        void listening.then(stop => stop(), () => {});
      };
    }

    let inFlight = false;
    let requested = false;
    const sweep = async (skipped = new Set<string>()): Promise<void> => {
      if (cancelled) return;
      if (inFlight) { requested = true; return; }
      inFlight = true;
      const approvals = { ...useAgentDormancyStore.getState().approvals };
      const finishedApprovals = new Set<string>();
      const proposals: AgentDormancyProposal[] = [];
      const stopped: string[] = [];
      const stoppedIds = new Set<string>();
      let approvalsOnly = false;
      const samplePressure = (availableMemoryMiB: number | null, fragments: WindowFragment[], metadata: PtyMetadataSnapshot) => {
        const sample: DormancyPressureSample = {
          availableMemoryMiB, liveOnly: auto,
          paneCount: auto
            ? Array.from(new Set(delegatedTabs(fragments).map(tab => tab.sessionId)))
              .filter(id => id && metadata[id]?.agent_active && !stoppedIds.has(id)).length
            : countDormancySeats(useWorkspaceListStore.getState().workspaces, fragments),
        };
        useAgentDormancyStore.getState().setSample(sample);
        return sample;
      };
      // A sweep without the child or process list cannot act on pending approvals.
      let targetsRead = false;
      try {
        // If window enumeration fails, keep the drafts we heard about.
        const [memory, fragments] = await Promise.allSettled([
          getAvailableMemoryMiB(), delegationReadWithTimeout(getWindowFragments()), forgetClosedWindowDrafts(),
        ]);
        if (cancelled) return;
        if (fragments.status !== "fulfilled" || !Array.isArray(fragments.value)) return;
        let ptyMetadata: PtyMetadataSnapshot;
        try {
          ptyMetadata = await getPtyMetadataSnapshot();
        } catch (error) {
          console.warn("[mycmux] agent dormancy metadata sweep failed", error);
          return;
        }
        if (cancelled) return;

        let sample = samplePressure(memory.status === "fulfilled" ? memory.value : null, fragments.value, ptyMetadata);
        const jobs = await collect(fragments.value, ptyMetadata);
        for (const f of fragments.value) if (f.pending) skipped.add(f.window_label);
        if (mode !== "off") {
          const owners = Array.from(new Set(fragments.value.map(f => f.window_label)
            .filter(label => label !== windowLabel() && !skipped.has(label))));
          const peers = await Promise.allSettled(owners.map(peerDormancyJobs));
          for (const [index, result] of peers.entries()) {
            if (result.status === "fulfilled") jobs.push(...result.value);
            else skipped.add(owners[index]);
          }
        }
        // A successful observation can rule out a tab before it reaches the final checks.
        const unobserved = fragments.value.filter(f => skipped.has(f.window_label));
        for (const id of Object.keys(approvals)) {
          if (mode === "off" || (!jobs.some(job => job.sessionId === id) && !ownedElsewhere(id, unobserved)
            && !unavailable(fragments.value))) finishedApprovals.add(id);
        }
        targetsRead = true;
        if (mode !== "off") jobs.sort((a, b) => a.lastActivityAt - b.lastActivityAt);
        for (const { sessionId, owner, run } of jobs) {
          if (cancelled) return;
          const approval = mode !== "off" ? approvals[sessionId] : undefined;
          if ((owner && skipped.has(owner)) || (approvalsOnly && !approval) || stoppedIds.has(sessionId)) continue;
          let result;
          try {
            result = await run({ sample, approval, mode });
          } catch {
            approvalsOnly = true;
            continue;
          }
          if (cancelled) return;
          if (result && "unavailable" in result) {
            if (owner) skipped.add(owner);
            continue;
          }
          // A lost reply can hide a successful stop. Measure before checking another tab.
          let missedReply = false;
          if (result && "missedReply" in result) {
            missedReply = true;
            if (owner && !result.responsive) skipped.add(owner);
          } else {
            if (approval) finishedApprovals.add(sessionId);
            if (!result) continue;
            if ("proposal" in result) {
              proposals.push(result.proposal);
              continue;
            }
            stoppedIds.add(sessionId);
            if (result.automatic) stopped.push(result.stopped);
            else if (!approval) continue; // Ordinary idle stops do not end the sweep.
          }
          if (!auto && !approval) continue;
          try {
            const measure = () => Promise.all([
              getAvailableMemoryMiB(), getPtyMetadataSnapshot(), delegationReadWithTimeout(getWindowFragments()),
            ]);
            const readings = missedReply ? await withDormancyStop(measure, () => { void sweep(skipped); }) : await measure();
            if (!readings) {
              targetsRead = false;
              return;
            }
            if (cancelled) return;
            const [available, processes, latestFragments] = readings;
            const previous = processes[sessionId];
            if (missedReply && approval && !previous?.agent_active) finishedApprovals.add(sessionId);
            if (missedReply && !navigator.locks && previous?.agent_active
              && sessionDormant(sessionId, previous.agent_session_id ?? null)) return;
            for (const f of latestFragments) if (f.pending) skipped.add(f.window_label);
            sample = samplePressure(available, latestFragments, processes);
            const stage = dormancyPressureStage(sample, pressureSettings, mode);
            // Ending automatic stops must not consume approvals farther down the list.
            approvalsOnly ||= stage !== "pressure" && stage !== "severe";
          } catch {
            approvalsOnly = true;
          }
        }
      } finally {
        if (!cancelled && stopped.length) {
          useToastStore.getState().pushToast(`「${stopped.join("」「")}」を休止しました。開くと続きから使えます。`,
            "info", undefined, undefined, undefined, "system");
        }
        if (!cancelled && targetsRead) {
          const state = useAgentDormancyStore.getState();
          const previousIds = new Set(state.proposals.map(entry => entry.sessionId));
          // Keep queued approvals visible, including clicks made while this sweep was running.
          const pending = state.proposals.filter(({ sessionId }) => state.approvals[sessionId]
            && !finishedApprovals.has(sessionId) && !proposals.some(p => p.sessionId === sessionId));
          if (pending.length) {
            proposals.push(...pending);
            proposals.sort((a, b) => a.lastActivityAt - b.lastActivityAt);
          }
          state.setProposals(proposals);
          state.finishApprovals([...finishedApprovals]);
          if (proposals.some((entry) => !previousIds.has(entry.sessionId))) {
            useToastStore.getState().pushToast(`休止候補が${proposals.length}件あります。「候補を確認」で選べます。`, "info", undefined,
              isDetachedDashboardHost() ? undefined : [{ label: "候補を確認", run: openTabSweepInDashboard }], undefined, "system");
          }
        }
        inFlight = false;
        if (requested && !cancelled) { requested = false; void sweep(); }
      }
    };

    void sweep();
    const reviewRequested = () => { void sweep(); };
    window.addEventListener(AGENT_DORMANCY_REVIEW_EVENT, reviewRequested);
    const intervalId = window.setInterval(() => {
      void sweep();
    }, AGENT_DORMANT_SWEEP_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      window.removeEventListener(AGENT_DORMANCY_REVIEW_EVENT, reviewRequested);
      useAgentDormancyStore.getState().setProposals([]);
    };
  }, [ready, leader, thresholdMs, pressureSettings, pressureMode, allowCompletion]);
}
