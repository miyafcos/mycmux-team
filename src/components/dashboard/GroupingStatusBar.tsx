import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { useEffect, useMemo, useState } from "react";
import { agentWireTrialBoot } from "../../lib/agentWireProduct";
import { trialHoldMessage } from "../../lib/agentWireLifecycle";
import { withRestartHold } from "../../lib/forcedAutoUpdater";

import { useGroupingRuntimeStore } from "../../stores/groupingRuntimeStore";
import { useToastStore } from "../../stores/toastStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { tabGroupingStrings } from "./dashboardStrings";
import {
  selectGroupingStatusBarView,
  type GroupingStatusActionId,
} from "./groupingStatusBarModel";
import "./GroupingStatusBar.css";

export function GroupingStatusBar() {
  const runtime = useGroupingRuntimeStore();
  const workspaceState = useWorkspaceListStore();
  const [appVersion, setAppVersion] = useState("unknown");
  // The refusal of the held restart, which names the agent whose child did not stop.
  const [restartHeld, setRestartHeld] = useState<string | null>(null);

  useEffect(() => {
    void getVersion().then(setAppVersion).catch(() => {});
  }, []);

  const view = useMemo(() => {
    const paneCount = workspaceState.workspaces.reduce((count, workspace) => count + workspace.panes.length, 0);
    const tabCount = workspaceState.workspaces.reduce(
      (count, workspace) => count + workspace.panes.reduce((paneTotal, pane) => paneTotal + pane.tabs.length, 0),
      0,
    );
    return selectGroupingStatusBarView(runtime, {
      appVersion,
      layoutRevision: workspaceState.layoutRevision,
      workspaceCount: workspaceState.workspaces.length,
      paneCount,
      tabCount,
    });
  }, [appVersion, runtime, workspaceState.layoutRevision, workspaceState.workspaces]);

  if (!view) return null;

  const runAction = (id: GroupingStatusActionId) => {
    if (id === "copy_diagnostics" && view.kind === "poisoned") {
      void navigator.clipboard?.writeText(JSON.stringify(view.diagnosticPayload, null, 2));
      return;
    }
    if (id === "restart_app") {
      setRestartHeld(null);
      const reportFailure = (error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        if (reason === "update_save_cancelled") return;
        const code = agentWireTrialBoot() ? reason : null;
        if (trialHoldMessage(code)) setRestartHeld(code);
        else useToastStore.getState().pushToast(reason === "update_drafts_unconfirmed"
          ? tabGroupingStrings.statusRestartUnconfirmed : tabGroupingStrings.statusRestartFailed, "error");
      };
      void withRestartHold("recovery", () => relaunch().catch(reportFailure)).catch(reportFailure);
      return;
    }
    if (id === "inspect_layout") {
      const minimap = document.querySelector<HTMLElement>(".cmux-minimap-panel");
      minimap?.scrollIntoView({ block: "nearest" });
      (minimap?.querySelector<HTMLElement>("button, [tabindex]") ?? minimap)?.focus();
      return;
    }
  };

  return <section
    className="cmux-grouping-status-bar"
    data-kind={view.kind}
    role={view.kind === "poisoned" ? "alert" : "status"}
  >
    <div className="cmux-grouping-status-copy">
      <span>{view.message}</span>
      {view.warning ? <span className="cmux-grouping-status-warning">{view.warning}</span> : null}
      {restartHeld ? <span className="cmux-grouping-status-warning">{trialHoldMessage(restartHeld)}</span> : null}
    </div>
    {view.actions.length > 0 ? <div className="cmux-grouping-status-actions">
      {view.actions.map((item) => <button
        key={item.id}
        type="button"
        disabled={!item.enabled}
        onClick={() => runAction(item.id)}
      >{item.label}</button>)}
    </div> : null}
  </section>;
}
