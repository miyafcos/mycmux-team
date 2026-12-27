import { useLiveBriefStore } from "../../stores/liveBriefStore";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import type { DashboardCardModel } from "./dashboardModel";
import { canonicalPeerWindowTabs } from "./peerWindowTabs";
import { usePeerWindowTabsStore } from "./peerWindowTabsStore";

interface ImageTarget {
  card: DashboardCardModel;
  binding: string | null;
}

/** Read both local and detached tabs at the instant of the check, not from
 * the render that opened the file picker. Pin identities, not working status. */
export function snapshotImageTargets(targets: readonly DashboardCardModel[]): ImageTarget[] {
  const workspaces = useWorkspaceListStore.getState().workspaces;
  const tabs = new Map(workspaces.flatMap(w => w.panes.flatMap(p => p.tabs.map(tab => [tab.id, tab] as const))));
  const peers = canonicalPeerWindowTabs(usePeerWindowTabsStore.getState().index, workspaces);
  for (const { tab } of peers) tabs.set(tab.id, tab);
  const { briefsBySession } = useLiveBriefStore.getState();
  const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
  return targets.map(card => {
    const tab = tabs.get(card.tab.id);
    if (!tab || tab.sessionId !== card.tab.sessionId || tab.type === "web" || tab.lifecycle === "declared") {
      return { card, binding: null };
    }
    const id = tab.sessionId;
    const brief = briefsBySession[id];
    const meta = metadata[id];
    const live = volatileMetadata[id];
    // A new agent binding may reach one store before the others. Compare
    // each source independently so an older cached ID cannot hide a switch.
    const binding = JSON.stringify([
      tab.id, id, tab.agentKind, tab.agentSessionId, tab.claudeSessionId,
      meta?.agentKind, meta?.agentSessionId, meta?.claudeSessionId,
      live?.liveAgentKind, live?.liveAgentSessionId, live?.liveAgentStartedAt,
      brief?.ptySessionId, brief?.ptyInstanceId, brief?.ptyGeneration, brief?.agentKind, brief?.agentSessionId,
      brief?.promptEventId, brief?.promptHash, brief?.ptyInputRevision, brief?.operationalState === "needsHuman",
      brief?.agentKind === "codex" && brief.operationalState === "needsHuman" ? brief.sourceRevision : null,
    ]);
    return { card: { ...card, tab, brief }, binding };
  });
}
