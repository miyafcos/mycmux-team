import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getTabDisplayLabel } from "../../lib/tabDisplayLabel";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import type { PaneTab } from "../../types";
import { tearoutStrings } from "./tearoutStrings";

export function useDetachedPaneTitle(tabs: readonly PaneTab[]): string {
  const title = usePaneMetadataStore(state => tabs.length === 1
    ? getTabDisplayLabel(tabs[0], true, state.metadata, state.volatileMetadata)
    : tearoutStrings.windowTitle(tabs.length));
  useEffect(() => {
    document.title = title;
    void getCurrentWindow().setTitle(title).catch(() => { /* title is cosmetic */ });
  }, [title]);
  return title;
}
