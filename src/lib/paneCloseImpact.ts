import type { Pane, PaneTab } from "../types";
import type { PaneMetadata, PaneVolatileMetadata } from "../stores/paneMetadataStore";
import { getTabDisplayLabel } from "./tabDisplayLabel";
import { deriveDisplayStatus } from "./notificationStatus";
import { isDeclaredTab } from "./tabLifecycle";
import { hasHumanSent } from "./humanSent";
import { isSeatRunning, type Seat } from "./seat";
import { useSessionAttentionStore } from "../stores/sessionAttentionStore";
import type { useComposerStore } from "../stores/composerStore";

type ComposerDrafts = Pick<ReturnType<typeof useComposerStore.getState>,
  "draftBySession" | "dashboardImagesBySession" | "mentionTokensBySession" | "pendingBySession" | "paneSendsBySession">;

type Seats = Readonly<Record<string, Seat | undefined>>;
const currentSeats = (): Seats => useSessionAttentionStore.getState().seatBySession;

export interface PaneCloseVictim {
  sessionId: string;
  label: string;
  reason: "working" | "agent";
}

export function collectPaneCloseVictims(
  panes: readonly Pane[],
  metadataBySession: Record<string, PaneMetadata | undefined>,
  volatileMetadataBySession: Record<string, PaneVolatileMetadata | undefined> = {},
  seatBySession: Seats = currentSeats(),
): PaneCloseVictim[] {
  return panes.flatMap((pane) => pane.tabs.flatMap((tab) => {
    const metadata = metadataBySession[tab.sessionId];
    const volatileMetadata = volatileMetadataBySession[tab.sessionId];
    const reason = deriveVictimReason(tab, metadata, volatileMetadata, seatBySession[tab.sessionId]);
    if (!reason) return [];
    return [{
      sessionId: tab.sessionId,
      label: getTabDisplayLabel(tab, tab.id === pane.activeTabId, metadataBySession, volatileMetadataBySession),
      reason,
    }];
  }));
}

/** Live agent tabs that would be terminated by closing the supplied panes. */
export function collectLiveAgentTabs(
  panes: readonly Pane[],
  metadataBySession: Record<string, PaneMetadata | undefined>,
  volatileMetadataBySession: Record<string, PaneVolatileMetadata | undefined> = {},
  seatBySession: Seats = currentSeats(),
): PaneCloseVictim[] {
  return panes.flatMap((pane) => pane.tabs.flatMap((tab) => {
    const metadata = metadataBySession[tab.sessionId];
    const volatileMetadata = volatileMetadataBySession[tab.sessionId];
    // agy has no saved agent kind; only the live observation names it.
    const agentKind = volatileMetadata?.liveAgentKind ?? metadata?.agentKind ?? tab.agentKind;
    if (!agentKind || !deriveVictimReason(tab, metadata, volatileMetadata, seatBySession[tab.sessionId])) return [];
    return [{
      sessionId: tab.sessionId,
      label: getTabDisplayLabel(tab, tab.id === pane.activeTabId, metadataBySession, volatileMetadataBySession),
      reason: "agent" as const,
    }];
  }));
}

function deriveVictimReason(
  tab: PaneTab,
  metadata: PaneMetadata | undefined,
  volatileMetadata: PaneVolatileMetadata | undefined,
  seat: Seat | undefined,
): PaneCloseVictim["reason"] | null {
  if ((tab.type !== undefined && tab.type !== "terminal") || isDeclaredTab(tab)) return null;
  // A Gemini login tab can take a prompt before the next foreground process report.
  if (tab.ephemeral && tab.launchEnv?.MYCMUX_LAUNCH_TARGET === "agy") {
    if (seat && (isSeatRunning(seat) || seat.turn_active || (seat.work.count ?? 0) > 0)) return "working";
    if (hasHumanSent(tab.sessionId)) return "agent";
  }
  if (volatileMetadata?.ptyAlive === false || metadata?.processIsShell === true) return null;
  if (deriveDisplayStatus(seat) === "working") return "working";
  if (volatileMetadata?.liveAgentKind || tab.agentKind || metadata?.agentKind || metadata?.processIsShell === false) return "agent";
  return null;
}

/** Sessions whose reply box holds input that no file keeps, so ending them loses it. */
export function sessionsWithUnsentDrafts(sessionIds: Iterable<string>, composer: ComposerDrafts): string[] {
  return [...new Set(sessionIds)].filter((id) => Boolean(composer.draftBySession[id]?.trim()
    || composer.dashboardImagesBySession[id]?.length || composer.mentionTokensBySession[id]?.length
    || composer.pendingBySession[id] || composer.paneSendsBySession[id]?.length));
}

export function paneCloseImpactMessage(victims: readonly PaneCloseVictim[]): string {
  return `稼働中のタブが ${victims.length} 個あります。閉じると、まとめて終了します。`;
}
