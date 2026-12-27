import { create } from "zustand";
import { clearPresendAttempts, forgetPresendTab, rememberPresendShell } from "../lib/presendReading";
import { codexRestoreNoticeEpoch } from "../lib/codexRestoreLifecycle";
import type { AgentSessionKind } from "../types";
import { isolateSubscribers } from "../lib/isolatedStoreListeners";
import { observationClockRolledBack } from "../lib/observationClock";

export type AgentStatus = "working" | "waiting" | "done" | "idle";

export interface PaneMetadata {
  lastLogLine?: string;
  notificationCount?: number;
  workDoneCount?: number;
  cwd?: string;
  gitBranch?: string;
  processTitle?: string;
  processIsShell?: boolean;
  /** Backend PTY output timestamp, independent of frontend visibility. */
  backendLastOutputAt?: number;
  backendProcessStatus?: "working" | "idle";
  outputActive?: boolean;
  workingPatternVisible?: boolean;
  agentStatus?: AgentStatus;
  /** Epoch milliseconds when the effective agent status last changed. */
  agentStatusAt?: number;
  /** Epoch milliseconds when the xterm-derived status last changed. */
  screenStatusAt?: number;
  lastNotificationKey?: string;
  claudeSessionId?: string;
  agentKind?: AgentSessionKind;
  agentSessionId?: string;
}

export type PaneVolatileMetadata = Pick<
  PaneMetadata,
  "processTitle" | "backendLastOutputAt" | "outputActive" | "workingPatternVisible"
> & {
  browserTitle?: string;
  liveAgentKind?: string | null;
  /** This PTY has shown a CLI, so a null liveAgentKind means it has exited. */
  liveAgentSeen?: boolean;
  ptyAlive?: boolean;
  liveAgentObservationKnown?: boolean;
  liveAgentObservedAt?: number;
  liveAgentChangedAt?: number;
  liveAgentSessionId?: string;
  liveAgentStartedAt?: number;
  liveAgentIdentityUnknownSince?: number;
  liveAgentStartUnknownSince?: number;
};

export interface PaneMetadataState {
  metadata: Record<string, PaneMetadata>;
  /** High-frequency display-only state. Never participates in persistence. */
  volatileMetadata: Record<string, PaneVolatileMetadata>;
  lastLog: Record<string, string>;
  /**
   * Epoch milliseconds when each session's `lastLog` entry last changed.
   * Its own slice, like `lastLog`, so streaming log updates never touch the
   * low-frequency `metadata` reference (see SocketListener's autosave
   * subscription). Consumers that summarise several sessions at once — the
   * sidebar's one-line preview — need this to pick the newest line instead of
   * whichever session happened to come last in iteration order.
   */
  lastLogAt: Record<string, number>;
  setMetadata: (sessionId: string, data: Partial<PaneMetadata>) => void;
  setVolatileMetadata: (sessionId: string, data: Partial<PaneVolatileMetadata>) => void;
  setLiveAgent: (sessionId: string, liveAgentKind: string | null, ptyAlive: boolean, evidence?: {
    observedAt?: number; agentSessionId?: string; startedAt?: number; turnStartedAt?: number;
  }) => void;
  clearAgentStatus: (sessionId: string) => void;
  clearClaudeSessionId: (sessionId: string) => void;
  clearAgentSessionId: (sessionId: string) => void;
  incrementNotification: (sessionId: string) => void;
  notifyWaiting: (sessionId: string, patternId: number) => boolean;
  notifyWorkDone: (sessionId: string) => boolean;
  clearNotification: (sessionId: string) => void;
  removeMetadata: (sessionId: string, disposition?: "moved") => void;
}

// Drop undefined-valued keys so a partial update never accidentally clears
// a previously-set field. Use clearAgentStatus for explicit clears.
function dropUndefined<T extends object>(data: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(data) as (keyof T)[]) {
    const value = data[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function effectiveAgentStatus(metadata?: PaneMetadata): AgentStatus {
  if (metadata?.agentStatus) return metadata.agentStatus;
  return metadata?.processIsShell === false ? "working" : "idle";
}

// The PTY generation that last showed a CLI, and whether that CLI has left it. A
// row cannot hold this: adoption rebuilds it, and another window can restart the
// PTY while the row still describes the previous one.
const cliSightings = new Map<string, {
  generation: number | null | undefined; kind: string; exited: boolean; hadConversation: boolean; exitRequested: boolean;
}>();

function currentCliSighting(sessionId: string) {
  const sighting = cliSightings.get(sessionId);
  return sighting && sighting.generation === codexRestoreNoticeEpoch(sessionId) ? sighting : undefined;
}

// A deliberate exit does not start a turn. Never infer it from a launch ID or a slow failure.
export function noteCliExitCommand(sessionId: string, line: string): void {
  if (line !== "/exit" && line !== "/quit") return;
  const sighting = currentCliSighting(sessionId);
  if (sighting && !sighting.exited) sighting.exitRequested = true;
}

/** True once the current PTY has shown a CLI, whether or not it is still there. */
export function cliHasStarted(sessionId: string): boolean {
  return currentCliSighting(sessionId) !== undefined;
}

/** True when the current PTY showed a CLI that has since exited. */
export function cliHasExited(sessionId: string): boolean {
  return currentCliSighting(sessionId)?.exited === true;
}

/** The launcher can be cleared from the tab once the shell stays in front. */
export function exitedCli(sessionId: string): Readonly<{ kind: string; hadConversation: boolean; exitRequested: boolean }> | undefined {
  const sighting = currentCliSighting(sessionId);
  return sighting?.exited ? sighting : undefined;
}

export const usePaneMetadataStore = create<PaneMetadataState>((set) => ({
  metadata: {},
  volatileMetadata: {},
  lastLog: {},
  lastLogAt: {},

  setMetadata: (sessionId, data) => set((state) => {
    const filtered = dropUndefined(data);
    if (Object.keys(filtered).length === 0) return state;
    const {
      lastLogLine,
      processTitle,
      backendLastOutputAt,
      outputActive,
      workingPatternVisible,
      ...metadataFields
    } = filtered;
    const volatileFields: Partial<PaneVolatileMetadata> = {
      processTitle,
      backendLastOutputAt,
      outputActive,
      workingPatternVisible,
    };
    const filteredVolatileFields = dropUndefined(volatileFields);
    const hasLastLogLine = Object.prototype.hasOwnProperty.call(filtered, "lastLogLine");
    const hasMetadataFields = Object.keys(metadataFields).length > 0;
    let nextLastLog = state.lastLog;
    let nextLastLogAt = state.lastLogAt;
    let nextMetadata = state.metadata;
    let nextVolatileMetadata = state.volatileMetadata;
    let changed = false;
    if (hasLastLogLine && lastLogLine !== undefined && state.lastLog[sessionId] !== lastLogLine) {
      nextLastLog = {
        ...state.lastLog,
        [sessionId]: lastLogLine,
      };
      nextLastLogAt = {
        ...state.lastLogAt,
        [sessionId]: Date.now(),
      };
      const prevMetadata = state.metadata[sessionId];
      if (prevMetadata) {
        // Preserve legacy getState().metadata reads without changing the low-frequency map reference.
        prevMetadata.lastLogLine = lastLogLine;
      } else {
        nextMetadata = {
          ...state.metadata,
          [sessionId]: { lastLogLine },
        };
      }
      changed = true;
    }
    if (Object.keys(filteredVolatileFields).length > 0) {
      const previousVolatile = state.volatileMetadata[sessionId];
      const volatileChanged = (Object.keys(filteredVolatileFields) as (keyof PaneVolatileMetadata)[])
        .some((key) => previousVolatile?.[key] !== filteredVolatileFields[key]);
      if (volatileChanged) {
        nextVolatileMetadata = {
          ...state.volatileMetadata,
          [sessionId]: { ...previousVolatile, ...filteredVolatileFields },
        };
        changed = true;
      }
    }
    if (!hasMetadataFields) {
      return changed
        ? {
            metadata: nextMetadata,
            volatileMetadata: nextVolatileMetadata,
            lastLog: nextLastLog,
            lastLogAt: nextLastLogAt,
          }
        : state;
    }
    const prev = nextMetadata[sessionId];
    // Reset the approval-notification dedupe key when the agent leaves waiting.
    let nextData: Partial<PaneMetadata> =
      metadataFields.agentStatus && metadataFields.agentStatus !== "waiting"
        ? { ...metadataFields, lastNotificationKey: undefined }
        : metadataFields;
    const observesStatus = Object.prototype.hasOwnProperty.call(metadataFields, "agentStatus")
      || Object.prototype.hasOwnProperty.call(metadataFields, "processIsShell");
    if (observesStatus) {
      const nextStatus = effectiveAgentStatus({ ...prev, ...nextData });
      if (prev?.agentStatusAt === undefined || nextStatus !== effectiveAgentStatus(prev)) {
        nextData = { ...nextData, agentStatusAt: Date.now() };
      }
    }
    if (Object.prototype.hasOwnProperty.call(metadataFields, "agentStatus")) {
      const nextScreenStatus = metadataFields.agentStatus;
      if (prev?.screenStatusAt === undefined || nextScreenStatus !== prev.agentStatus) {
        nextData = {
          ...nextData,
          screenStatusAt: nextData.agentStatusAt ?? Date.now(),
        };
      }
    }
    if (prev) {
      const keys = Object.keys(nextData) as (keyof PaneMetadata)[];
      const metadataChanged = keys.some((k) => prev[k] !== nextData[k]);
      if (!metadataChanged) return changed ? { lastLog: nextLastLog, lastLogAt: nextLastLogAt } : state;
    }
    nextMetadata = {
      ...nextMetadata,
      [sessionId]: { ...prev, ...nextData },
    };
    return {
      metadata: nextMetadata,
      volatileMetadata: nextVolatileMetadata,
      lastLog: nextLastLog,
      lastLogAt: nextLastLogAt,
    };
  }),

  setVolatileMetadata: (sessionId, data) => set((state) => {
    const filtered = dropUndefined(data);
    if (Object.keys(filtered).length === 0) return state;
    const previous = state.volatileMetadata[sessionId];
    const changed = (Object.keys(filtered) as (keyof PaneVolatileMetadata)[])
      .some((key) => previous?.[key] !== filtered[key]);
    // A restarted PTY's first reading may name no identity to replace the old mark.
    const stale = previous?.liveAgentSeen === true && !currentCliSighting(sessionId);
    if (!changed && !stale) return state;
    return {
      volatileMetadata: {
        ...state.volatileMetadata,
        [sessionId]: { ...previous, ...filtered, ...(stale ? { liveAgentSeen: undefined } : undefined) },
      },
    };
  }),

  // Null is an observation, not a missing partial-update field. Never write
  // live identity into the low-frequency persistence slice.
  setLiveAgent: (sessionId, liveAgentKind, ptyAlive, evidence) => set((state) => {
    const previous = state.volatileMetadata[sessionId];
    const now = Date.now();
    const at = evidence?.observedAt ?? now;
    const rolledBack = observationClockRolledBack(previous?.liveAgentObservedAt, now);
    if (!rolledBack && previous?.liveAgentObservedAt !== undefined && previous.liveAgentObservedAt > at) return state;
    const generation = codexRestoreNoticeEpoch(sessionId);
    rememberPresendShell(sessionId, generation, liveAgentKind === null);
    // A terminal being handed over has no generation for a moment; its mark stays for the generation it comes back with.
    if (!ptyAlive) { if (generation !== null) cliSightings.delete(sessionId); }
    const agentSessionId = liveAgentKind ? evidence?.agentSessionId : undefined;
    const startedAt = liveAgentKind ? evidence?.startedAt : undefined;
    const processChanged = rolledBack || previous?.liveAgentKind !== liveAgentKind
      || (agentSessionId !== undefined && previous?.liveAgentSessionId !== undefined && agentSessionId !== previous.liveAgentSessionId)
      || (startedAt !== undefined && previous?.liveAgentStartedAt !== undefined && startedAt !== previous.liveAgentStartedAt);
    if (ptyAlive && liveAgentKind) {
      const prior = currentCliSighting(sessionId);
      if (processChanged || !prior || prior.exited) {
        cliSightings.set(sessionId, {
          generation, kind: liveAgentKind, exited: false, hadConversation: false, exitRequested: false,
        });
      }
    }
    const sighting = currentCliSighting(sessionId);
    if (sighting && !sighting.exited) {
      // An ID may come from argv before the CLI starts. A turn must belong
      // to this process, even when it first reaches us on the exit tick.
      const birth = liveAgentKind ? startedAt : previous?.liveAgentStartedAt;
      const id = liveAgentKind ? agentSessionId : previous?.liveAgentSessionId;
      const turn = evidence?.turnStartedAt;
      if (id && birth && turn && turn >= birth && turn <= at) sighting.hadConversation = true;
      if (!liveAgentKind) sighting.exited = true;
    }
    const liveAgentSeen = sighting ? true : undefined;
    const unchanged = !rolledBack && previous?.liveAgentKind === liveAgentKind && previous?.ptyAlive === ptyAlive
      && previous?.liveAgentObservationKnown === true && previous.liveAgentSessionId === agentSessionId
      && previous.liveAgentStartedAt === startedAt && previous.liveAgentSeen === liveAgentSeen;
    // Keep fresh delegation evidence without publishing every monitor tick to
    // terminal rows. Identity, exit and rollback changes still publish at once.
    if (unchanged && previous.liveAgentObservedAt !== undefined && at - previous.liveAgentObservedAt < 30_000) return state;
    return { volatileMetadata: {
      ...state.volatileMetadata,
      [sessionId]: { ...previous, liveAgentKind, ptyAlive, liveAgentObservationKnown: true, liveAgentObservedAt: at,
        liveAgentSeen,
        liveAgentChangedAt: unchanged ? previous?.liveAgentChangedAt : at,
        liveAgentSessionId: agentSessionId, liveAgentStartedAt: startedAt,
        liveAgentIdentityUnknownSince: !liveAgentKind || agentSessionId !== undefined ? undefined
          : processChanged ? at : previous?.liveAgentIdentityUnknownSince ?? at,
        liveAgentStartUnknownSince: !liveAgentKind || startedAt !== undefined ? undefined
          : processChanged ? at : previous?.liveAgentStartUnknownSince ?? at },
    } };
  }),

  clearAgentStatus: (sessionId) => set((state) => {
    const prev = state.metadata[sessionId];
    if (!prev || prev.agentStatus === undefined) return state;
    const clearedAt = Date.now();
    return {
      metadata: {
        ...state.metadata,
        [sessionId]: {
          ...prev,
          agentStatus: undefined,
          agentStatusAt: clearedAt,
          screenStatusAt: clearedAt,
          lastNotificationKey: undefined,
        },
      },
    };
  }),

  clearClaudeSessionId: (sessionId) => set((state) => {
    const prev = state.metadata[sessionId];
    if (!prev?.claudeSessionId) return state;
    return {
      metadata: {
        ...state.metadata,
        [sessionId]: { ...prev, claudeSessionId: undefined },
      },
    };
  }),

  clearAgentSessionId: (sessionId) => set((state) => {
    const prev = state.metadata[sessionId];
    if (!prev?.agentSessionId && !prev?.agentKind) return state;
    return {
      metadata: {
        ...state.metadata,
        [sessionId]: {
          ...prev,
          agentKind: undefined,
          agentSessionId: undefined,
        },
      },
    };
  }),

  incrementNotification: (sessionId) => set((state) => {
    const prev = state.metadata[sessionId];
    const oldCount = prev?.notificationCount || 0;
    return {
      metadata: {
        ...state.metadata,
        [sessionId]: { ...prev, notificationCount: oldCount + 1 },
      },
    };
  }),

  notifyWaiting: (sessionId, patternId) => {
    const normalizedKey = `w:${patternId}`;
    let didNotify = false;

    set((state) => {
      const prev = state.metadata[sessionId];
      const oldCount = prev?.notificationCount || 0;
      const alreadyNotified =
        prev?.agentStatus === "waiting" &&
        prev?.lastNotificationKey === normalizedKey;

      if (alreadyNotified) {
        return state;
      }

      didNotify = true;

      return {
        metadata: {
          ...state.metadata,
          [sessionId]: {
            ...prev,
            agentStatus: "waiting",
            agentStatusAt: prev?.agentStatus === "waiting" && prev.agentStatusAt !== undefined
              ? prev.agentStatusAt
              : Date.now(),
            screenStatusAt: prev?.agentStatus === "waiting" && prev.screenStatusAt !== undefined
              ? prev.screenStatusAt
              : Date.now(),
            notificationCount: oldCount + 1,
            lastNotificationKey: normalizedKey,
          },
        },
      };
    });

    return didNotify;
  },

  notifyWorkDone: (sessionId) => {
    let didNotify = false;
    set((state) => {
      const prev = state.metadata[sessionId];
      const oldCount = prev?.workDoneCount || 0;
      didNotify = true;
      return {
        metadata: {
          ...state.metadata,
          [sessionId]: { ...prev, workDoneCount: oldCount + 1 },
        },
      };
    });
    return didNotify;
  },

  clearNotification: (sessionId) => set((state) => {
    const previous = state.metadata[sessionId];
    if (
      (previous?.notificationCount ?? 0) === 0
      && (previous?.workDoneCount ?? 0) === 0
    ) {
      return state;
    }
    return {
      metadata: {
        ...state.metadata,
        [sessionId]: {
          ...previous,
          notificationCount: 0,
          workDoneCount: 0,
        },
      },
    };
  }),

  removeMetadata: (sessionId, disposition) => {
    if (disposition === "moved") clearPresendAttempts(sessionId);
    else {
      forgetPresendTab(sessionId);
      cliSightings.delete(sessionId);
    }
    set((state) => {
      const { [sessionId]: _, ...rest } = state.metadata;
      const { [sessionId]: _volatile, ...volatileRest } = state.volatileMetadata;
      const { [sessionId]: _lastLog, ...lastLogRest } = state.lastLog;
      const { [sessionId]: _lastLogAt, ...lastLogAtRest } = state.lastLogAt;
      return {
        metadata: rest,
        volatileMetadata: volatileRest,
        lastLog: lastLogRest,
        lastLogAt: lastLogAtRest,
      };
    });
  },
}));
// A throwing background listener must not stop the metadata update that notified it half-way.
isolateSubscribers(usePaneMetadataStore, "paneMetadata");
