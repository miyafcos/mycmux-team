import { useCallback, useRef, type KeyboardEvent } from "react";
import { captureInputFocusReturn, focusController } from "../../lib/focusController";
import { createWorkspaceFromActiveFolder } from "../../lib/workspaceBootstrap";
import { useUiStore, useWorkspaceListStore } from "../../stores/workspaceStore";

export function selectFirstWorkspaceTab(id: string) {
  const workspace = useWorkspaceListStore.getState().getActiveWorkspace();
  if (workspace?.id !== id) return;
  const pane = workspace.panes[0];
  const tab = pane?.tabs.find(candidate => candidate.id === pane.activeTabId) ?? pane?.tabs[0];
  if (tab) focusController.request("programmatic", { sessionId: tab.sessionId, focus: tab.type !== "launcher" });
  return tab;
}

export function useNewWorkspace() {
  const cancelPicker = useRef<((event: KeyboardEvent) => void) | null>(null);
  const handleNewWorkspace = useCallback(() => {
    const previous = useWorkspaceListStore.getState().activeWorkspaceId;
    const session = useUiStore.getState().activePaneId;
    const restore = captureInputFocusReturn({ allowReselected: true });
    const id = createWorkspaceFromActiveFolder();
    if (!id) return;
    cancelPicker.current = null;
    const tab = selectFirstWorkspaceTab(id);
    if (!previous || tab?.type !== "launcher") return;
    const revision = useUiStore.getState().focusRevision;
    cancelPicker.current = event => {
      const list = useWorkspaceListStore.getState();
      const from = list.getWorkspace(previous);
      if (!from || list.activeWorkspaceId !== id || useUiStore.getState().focusRevision !== revision) return;
      // The one-click action has already created the workspace. Leaving the
      // picker must not discard it, its drafts or any tabs added meanwhile.
      event.preventDefault();
      event.stopPropagation();
      list.setActiveWorkspace(previous);
      if (session && from.panes.some(pane => pane.tabs.some(t => t.id === pane.activeTabId && t.sessionId === session))) {
        useUiStore.getState().setActivePaneId(session);
      }
      restore();
    };
  }, []);

  const handleLauncherEscape = (event: KeyboardEvent) => {
    if (!cancelPicker.current || event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing
      || event.nativeEvent.keyCode === 229 || !(event.target instanceof HTMLInputElement)
      // The first Escape clears the search, as in any launcher.
      || event.target.value) return;
    const picker = event.target.closest("[data-launcher-pane]");
    if (!picker || picker.querySelector("input") !== event.target || picker.querySelector("[data-launcher-spec]")) return;
    const cancel = cancelPicker.current;
    cancelPicker.current = null;
    cancel(event);
  };
  return { handleNewWorkspace, handleLauncherEscape };
}
