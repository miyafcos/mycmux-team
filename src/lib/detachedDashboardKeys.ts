import { isEditableTarget } from "./keybindings";
import { useKeybindingStore } from "../stores/keybindingStore";
import { toggleDetachedDashboard, type DashboardTarget } from "../components/layout/openDashboardForTab";

// Keep AppShell's fixture-delimited helpers in place.
function isXtermTarget(target: EventTarget | null): boolean {
  return Boolean((target as HTMLElement | null)?.closest(".xterm"));
}

export function handleDetachedDashboardKey(event: KeyboardEvent, target?: DashboardTarget, reopen?: () => void): void {
  if (document.getElementById("closed-tabs-panel") || event.isComposing || event.repeat
    || (isEditableTarget(event.target) && !isXtermTarget(event.target))) return;
  const action = useKeybindingStore.getState().getActionsForEvent(event)[0];
  if (action === "pane.reopen" && reopen) {
    event.preventDefault();
    reopen();
  } else if (action === "dashboard.open") {
    event.preventDefault();
    toggleDetachedDashboard(target);
  }
}
