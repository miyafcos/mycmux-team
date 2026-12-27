import {
  holdDormantSessions, isHeldDormantSession, isTearoutSessionDormant, startDormantTearoutSession,
} from "../../lib/tearout/sessionAttachment";
import { isRearranging } from "../../stores/groupingRuntimeStore";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import type { Workspace } from "../../types";

export interface SessionHold {
  /** Call once applied: tabs in the other workspaces start when someone opens the workspace, as before. */
  watch(): void;
  /** The apply failed: back to how it was. */
  release(): void;
  /** The old layout is back. Taking an apply back starts no conversation either. */
  settle(applied: readonly Workspace[], shownBefore: string | null, restored: readonly Workspace[], shown: string | null): void;
}

interface Held { id: string; onOpen: boolean; waited: boolean; hadButton: boolean }

/** Held sessions that start when someone opens the workspace they are in. */
const waiting = new Set<string>();
let subscribed = false;

function startWaitingIn(workspaceId: string | null, behindOnly = false): void {
  const workspace = useWorkspaceListStore.getState().workspaces.find((item) => item.id === workspaceId);
  for (const pane of workspace?.panes ?? []) {
    for (const tab of pane.tabs) {
      if (behindOnly && tab.id === pane.activeTabId) continue;
      if (waiting.delete(tab.sessionId) && isHeldDormantSession(tab.sessionId)) startDormantTearoutSession(tab.sessionId);
    }
  }
}

function subscribe(): void {
  if (subscribed) return;
  subscribed = true;
  useWorkspaceListStore.subscribe((state, previous) => {
    if (!waiting.size || state.activeWorkspaceId === previous.activeWorkspaceId || isRearranging()) return;
    startWaitingIn(state.activeWorkspaceId);
  });
}

/** Terminals that do not run and that the new arrangement would mount again. */
function toHold(
  before: readonly Workspace[],
  after: readonly Workspace[],
  shownBefore: string | null,
  shown: string | null,
  running: (id: string) => boolean,
): Held[] {
  const frontBefore = new Map(before.flatMap((workspace) => workspace.panes.map((pane) => [pane.id, pane.activeTabId] as const)));
  const onScreen = new Set(before.find((workspace) => workspace.id === shownBefore)?.panes.map((pane) => pane.activeTabId));
  const held: Held[] = [];
  for (const workspace of after) {
    const focused = workspace.id === shown;
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find((item) => item.id === pane.activeTabId);
      if (!tab || (tab.type ?? "terminal") !== "terminal" || tab.lifecycle === "declared") continue;
      const id = tab.sessionId;
      if (!id || running(id)) continue;
      // A button from an earlier rearrangement follows its tab: out of view it starts when opened.
      const ours = isHeldDormantSession(id);
      // Nothing remounts a tab that stays the front of its pane, on screen or out of view.
      if (!ours && frontBefore.get(pane.id) === tab.id && (onScreen.has(tab.id) || !focused)) continue;
      // A button that was already there for another reason is left as it is.
      if (!ours && isTearoutSessionDormant(id)) continue;
      held.push({ id, onOpen: !focused, waited: waiting.has(id), hadButton: ours });
    }
  }
  return held;
}

function hold(items: readonly Held[]): void {
  // Until `watch` says again which of them start when their workspace is opened.
  for (const { id } of items) waiting.delete(id);
  holdDormantSessions(items.map(({ id }) => id));
}

function watch(items: readonly Held[]): void {
  for (const { id, onOpen } of items) if (onOpen) waiting.add(id);
  subscribe();
  // One from an earlier rearrangement, now behind another tab on screen, starts when someone opens that tab.
  startWaitingIn(useWorkspaceListStore.getState().activeWorkspaceId, true);
}

function putBack(items: readonly Held[]): void {
  for (const { id, waited, hadButton } of items) {
    waiting.delete(id);
    // A button that was there before the apply stays, unless the session was started since.
    if (!hadButton) startDormantTearoutSession(id);
    else if (waited && isHeldDormantSession(id)) waiting.add(id);
  }
}

/**
 * Rearranging starts no conversation by itself. A terminal that is not running
 * and would be mounted again by the new arrangement waits behind the
 * "このタブを起動する" button. `live` holds the session ids with a running terminal.
 * When they could not be read, the apply holds nothing and only taking it back does.
 */
export function holdUnstartedSessions(
  before: readonly Workspace[],
  after: readonly Workspace[],
  activeWorkspaceId: string | null,
  focusWorkspaceId: string | null,
  live?: ReadonlySet<string>,
): SessionHold {
  const held = live ? toHold(before, after, activeWorkspaceId, focusWorkspaceId, (id) => live.has(id)) : [];
  hold(held);
  return {
    watch: () => watch(held),
    release: () => putBack(held),
    settle(applied, shownBefore, restored, shown) {
      // Started from its button, or by opening its workspace. It may have ended or gone dormant since.
      const started = new Set(held.filter((item) => !isHeldDormantSession(item.id)).map((item) => item.id));
      const { volatileMetadata } = usePaneMetadataStore.getState();
      const next = toHold(applied, restored, shownBefore, shown,
        (id) => volatileMetadata[id]?.ptyAlive ?? (started.has(id) || live?.has(id) === true));
      const stays = new Set(next.map((item) => item.id));
      // Behind another tab again, where it starts when someone opens it.
      putBack(held.filter((item) => !stays.has(item.id)));
      hold(next);
      watch(next);
    },
  };
}
