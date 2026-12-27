import { getCurrentWebview } from "@tauri-apps/api/webview";
import { usePaneMetadataStore } from "../stores/paneMetadataStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";

/** Page titles can change every second without changing the saved layout. */
export function updateBrowserTabTitle(tabId: string, title: string): void {
  const state = useWorkspaceListStore.getState();
  for (const workspace of state.workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find(candidate => candidate.id === tabId);
      if (!tab) continue;
      if (tab.type === "web" && tab.presetId === "browser") {
        usePaneMetadataStore.getState().setVolatileMetadata(tab.sessionId, { browserTitle: title });
      }
      return;
    }
  }
}

/** The window hears about its own web tabs only. Returns the way to stop. */
export function followBrowserTabTitles(): () => void {
  if (!("__TAURI_INTERNALS__" in window)) return () => {};
  let stopped = false;
  let stop: (() => void) | undefined;
  void getCurrentWebview().listen<[string, string]>("web-pane-title", ({ payload }) => {
    updateBrowserTabTitle(payload[0], payload[1]);
  }).then(unlisten => { if (stopped) unlisten(); else stop = unlisten; })
    .catch(error => console.warn("[mycmux] web tab titles are not available:", error));
  return () => { stopped = true; stop?.(); };
}
