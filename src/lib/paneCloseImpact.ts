import type { Pane, PaneTab } from "../types";
import type { PaneMetadata, PaneVolatileMetadata } from "../stores/paneMetadataStore";
import { getTabDisplayLabel } from "./tabDisplayLabel";
import { deriveDisplayStatus } from "./notificationStatus";
import { isDeclaredTab } from "./tabLifecycle";
import type { useComposerStore } from "../stores/composerStore";

type ComposerDrafts = Pick<ReturnType<typeof useComposerStore.getState>,
  "draftBySession" | "dashboardImagesBySession" | "mentionTokensBySession" | "pendingBySession" | "paneSendsBySession">;

export interface PaneCloseVictim {
  sessionId: string;
  label: string;
  reason: "working" | "agent";
}

export function collectPaneCloseVictims(
  panes: readonly Pane[],
  metadataBySession: Record<string, PaneMetadata | undefined>,
  volatileMetadataBySession: Record<string, PaneVolatileMetadata | undefined> = {},
): PaneCloseVictim[] {
  return panes.flatMap((pane) => pane.tabs.flatMap((tab) => {
    const metadata = metadataBySession[tab.sessionId];
    const volatileMetadata = volatileMetadataBySession[tab.sessionId];
    const reason = deriveVictimReason(tab, metadata, volatileMetadata);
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
): PaneCloseVictim[] {
  return panes.flatMap((pane) => pane.tabs.flatMap((tab) => {
    const metadata = metadataBySession[tab.sessionId];
    const volatileMetadata = volatileMetadataBySession[tab.sessionId];
    // agy has no saved agent kind; only the live observation names it.
    const agentKind = volatileMetadata?.liveAgentKind ?? metadata?.agentKind ?? tab.agentKind;
    if (!agentKind || !deriveVictimReason(tab, metadata, volatileMetadata)) return [];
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
): PaneCloseVictim["reason"] | null {
  if ((tab.type !== undefined && tab.type !== "terminal") || isDeclaredTab(tab)
    || volatileMetadata?.ptyAlive === false || metadata?.processIsShell === true) return null;
  if (deriveDisplayStatus(metadata, volatileMetadata) === "working") return "working";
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
  const listed = victims.slice(0, 5).map((victim) => `・${victim.label}`);
  const remaining = victims.length - listed.length;
  if (remaining > 0) listed.push(`ほか ${remaining} 件`);
  return [
    `稼働中のタブが ${victims.length} 個あります。閉じると、まとめて終了します。`,
    ...listed,
  ].join("\n");
}
