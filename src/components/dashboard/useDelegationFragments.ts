import { useEffect } from "react";
import { getWindowFragments } from "../../lib/ipc";
import type { Workspace } from "../../types";
import { delegationReadWithTimeout, rememberDelegationFragments } from "./delegationModel";

/** Keeps the other windows' tabs known while some tab here was handed work, so a new one can name its caller. */
export function useDelegationFragments(workspaces: readonly Workspace[]): void {
  const delegated = workspaces.some(workspace => workspace.panes.some(pane => pane.tabs.some(tab => tab.delegatedByTabId)));
  useEffect(() => {
    if (!delegated) return;
    let alive = true, inFlight = false, warned = false;
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const fragments = await delegationReadWithTimeout(getWindowFragments());
        if (alive) rememberDelegationFragments(fragments);
        warned = false;
      } catch (error) {
        if (alive && !warned) { console.warn("[dashboard] Failed to read the other windows' tabs:", error); warned = true; }
      } finally { inFlight = false; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 15_000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [delegated]);
}
