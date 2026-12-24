import { canonicalPeerWindowTabs } from "../../components/dashboard/peerWindowTabs";
import { usePeerWindowTabsStore } from "../../components/dashboard/peerWindowTabsStore";
import { hasDirtyArtifactDrafts, unsavedMoveNotice } from "../../stores/artifactDraftStore";
import { useComposerStore } from "../../stores/composerStore";
import { DASHBOARD_INBOX_COLUMN_ID } from "../../stores/dashboardViewStore";
import { useToastStore } from "../../stores/toastStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { sessionsWithUnsentDrafts } from "../paneCloseImpact";

/** Every session whose reply column can hold input here: own tabs and other windows' tabs. */
function columnSessions(workspaces: ReturnType<typeof useWorkspaceListStore.getState>["workspaces"]): string[] {
  // Even columns for another window keep their edits here. Ignore orphaned
  // files for closed tabs, which the user can no longer remove from a column.
  const sessions = workspaces.flatMap(ws => ws.panes.flatMap(pane => pane.tabs.map(tab => tab.sessionId)));
  for (const peer of canonicalPeerWindowTabs(usePeerWindowTabsStore.getState().index, workspaces)) {
    sessions.push(peer.tab.sessionId);
  }
  return sessions;
}

/** What closing this whole window would end: the columns and the inbox. */
export function windowComposerSessions(workspaces = useWorkspaceListStore.getState().workspaces): string[] {
  return [...columnSessions(workspaces), DASHBOARD_INBOX_COLUMN_ID];
}

/** Reply-box input anywhere in this window, which closing the window would drop. */
export function windowHasUnsentDrafts(): boolean {
  return sessionsWithUnsentDrafts(windowComposerSessions(), useComposerStore.getState()).length > 0;
}

/** Docking destroys this renderer. Only pane sends have a transfer protocol. */
export function refuseDockWithDrafts(workspaces = useWorkspaceListStore.getState().workspaces): boolean {
  const toast = useToastStore.getState();
  if (hasDirtyArtifactDrafts()) {
    toast.pushToast(unsavedMoveNotice, "warning");
    return true;
  }

  const sessions = columnSessions(workspaces);
  const state = useComposerStore.getState();
  const inbox = DASHBOARD_INBOX_COLUMN_ID;
  const describe = (ids: string[]) => {
    const items = [];
    if (ids.some(id => state.draftBySession[id])) items.push("書きかけの文");
    else if (ids.some(id => state.mentionTokensBySession[id]?.length)) items.push("宛先");
    if (ids.some(id => state.dashboardImagesBySession[id]?.length)) items.push("未送信の画像");
    return items.join("と");
  };
  const inboxDraft = describe([inbox]);
  const columnDraft = describe(sessions);
  const remaining = [inboxDraft && `受信箱に${inboxDraft}`, columnDraft && `会話の列に${columnDraft}`].filter(Boolean);
  if (remaining.length) {
    toast.pushTransferReservationNotice(`${remaining.join("、")}が残っています。送信するか、不要なものを消してからウィンドウを戻してください。`);
    return true;
  }
  if (state.pendingBySession[inbox] || sessions.some(id => state.pendingBySession[id])) {
    toast.pushTransferReservationNotice("送信中です。送信が終わってから、もう一度ウィンドウを戻してください。");
    return true;
  }
  return false;
}
