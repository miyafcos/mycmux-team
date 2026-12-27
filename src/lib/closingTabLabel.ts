import type { PaneTab } from "../types";
import { usePaneMetadataStore, type PaneMetadata, type PaneVolatileMetadata } from "../stores/paneMetadataStore";
import { getTabDisplayLabel, tabServiceName } from "./tabDisplayLabel";

// Its own file: agentWireProduct uses this, and ipc loads agentWireProduct.
export function closingTabLabel(
  tab: PaneTab,
  metadataBySession: Record<string, PaneMetadata | undefined> = usePaneMetadataStore.getState().metadata,
  volatileBySession: Record<string, PaneVolatileMetadata | undefined> = usePaneMetadataStore.getState().volatileMetadata,
): string {
  const name = getTabDisplayLabel(tab, true, metadataBySession, volatileBySession);
  if (tab.type && tab.type !== "terminal" && tab.type !== "web") return name;
  const service = tabServiceName(tab, metadataBySession[tab.sessionId], volatileBySession?.[tab.sessionId]);
  return service && name !== service && !name.startsWith(service + " · ") ? `${name}（${service}）` : name;
}
