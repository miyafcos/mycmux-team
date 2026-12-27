import type { WindowFragment } from "../../lib/ipc";
import type { PaneVolatileMetadata } from "../../stores/paneMetadataStore";
import type { PaneTab, Workspace } from "../../types";
import { isSeatRunning, type Seat } from "../../lib/seat";
import { hasRunningChildWork } from "../../lib/agentDormancy";

export const DELEGATION_PARENT_TTL_MS = 120_000;
export const DELEGATION_QUERY_TIMEOUT_MS = 5_000;

export class DelegationTimeoutError extends Error {}

export async function delegationReadWithTimeout<T>(read: Promise<T>, timeoutMs = DELEGATION_QUERY_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DelegationTimeoutError("delegation observation timed out")), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

/** Published workspaces win over pending adoption copies; a tab has one owner. */
export function canonicalFragmentTabs(fragments: readonly WindowFragment[]) {
  const workspaces = new Set<string>(), tabs = new Set<string>();
  return [...fragments].sort((a, b) => Number(Boolean(a.pending)) - Number(Boolean(b.pending)))
    .flatMap(fragment => fragment.workspaces.flatMap(workspace => {
      if (workspaces.has(workspace.id)) return [];
      workspaces.add(workspace.id);
      return workspace.panes.flatMap(pane => (pane.tabs ?? []).filter(tab => {
        if (!tab.tab_id || tabs.has(tab.tab_id)) return false;
        tabs.add(tab.tab_id);
        return true;
      }));
    }));
}

// Facts already read by the dashboard; creating a seat never initiates a read.
let knownPeerTabs: ReturnType<typeof canonicalFragmentTabs> = [];
export function rememberDelegationFragments(fragments: readonly WindowFragment[]): void {
  knownPeerTabs = canonicalFragmentTabs(fragments);
}
export function delegationForCaller(workspaces: readonly Workspace[],
  observations: Record<string, PaneVolatileMetadata | undefined>, anchorSessionId: string | undefined,
  anchorTabId?: string, anchorAgentSessionId?: string): Pick<PaneTab, "delegatedByTabId" | "delegatedByAgentSessionId" | "delegatedAt"> {
  if (!anchorSessionId && !anchorTabId) return {};
  const local = anchorSessionId ? workspaces.flatMap(workspace => workspace.panes.flatMap(pane => pane.tabs))
    .find(tab => tab.sessionId === anchorSessionId && (tab.type === undefined || tab.type === "terminal")) : undefined;
  const peer = anchorSessionId ? knownPeerTabs.find(tab => tab.session_id === anchorSessionId && (tab.type == null || tab.type === "terminal")) : undefined;
  const id = local?.id ?? peer?.tab_id ?? anchorTabId;
  if (!id) return { delegatedAt: Date.now() };
  const observation = anchorSessionId ? observations[anchorSessionId] : undefined;
  return {
    delegatedByTabId: id,
    delegatedByAgentSessionId: anchorAgentSessionId ?? (observation?.liveAgentObservationKnown === false
      || (observation?.liveAgentObservedAt !== undefined && Date.now() - observation.liveAgentObservedAt >= DELEGATION_PARENT_TTL_MS)
      ? undefined : observation?.liveAgentSessionId),
    delegatedAt: Date.now(),
  };
}

/** Limit on a child's unanswered question or leftover work without an end time. */
export const DELEGATED_WAIT_LIMIT_MS = 6 * 60 * 60_000;

export interface DelegatedTab {
  tabId: string;
  sessionId?: string | null;
  conversationId?: string | null;
  parentTabId?: string | null;
  parentConversationId?: string | null;
}

/** A child with a live process but no seat yet may still be working. */
export function childHoldsParent(seat: Seat | undefined, now: number): boolean {
  if (!seat || isSeatRunning(seat) || seat.kind === "unknown" || seat.scheduled) return true;
  if (seat.kind !== "needs_answer") {
    if (seat.turn_active || seat.work.count === null || hasRunningChildWork(seat)) return true;
    if (seat.work.count === 0) return false;
    const last = Math.max(seat.turn_ended_at ?? 0, seat.since ?? 0);
    return !last || now - last < DELEGATED_WAIT_LIMIT_MS;
  }
  // Waiting for permission can itself leave the count unknown.
  if ((seat.work.count ?? 0) > 0) return true;
  if (seat.turn_active && seat.ask?.blocking === false) return true;
  return !seat.ask?.since || now - seat.ask.since < DELEGATED_WAIT_LIMIT_MS;
}

/** True while work this tab handed out, directly or through its children, is not over. */
export function hasPendingDelegation(
  parent: Pick<DelegatedTab, "tabId" | "conversationId">,
  tabs: readonly DelegatedTab[],
  holds: (child: DelegatedTab) => boolean,
  seen = new Set<string>(),
): boolean {
  seen.add(parent.tabId);
  return tabs.some(child => child.parentTabId === parent.tabId
    // Another conversation in the same tab did not ask for this work.
    && (!child.parentConversationId || !parent.conversationId || child.parentConversationId === parent.conversationId)
    && !seen.has(child.tabId)
    && (holds(child) || hasPendingDelegation(child, tabs, holds, seen)));
}
