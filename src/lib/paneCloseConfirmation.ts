import { invoke } from "@tauri-apps/api/core";
import type { PtyMetadataSnapshot } from "./ipc";
import { codexRestoreNoticeActive, ptyExitConfirmed } from "./codexRestoreLifecycle";
import { isDeclaredTab } from "./tabLifecycle";
import { withTerminalDeadline } from "./terminalDeadline";
import { confirm } from "./appConfirmation";
import { pendingArtifactDiscard, type ArtifactDiscardConsent } from "../stores/artifactDraftStore";
import type { Pane } from "../types";
import { usePaneMetadataStore } from "../stores/paneMetadataStore";
import { useComposerStore } from "../stores/composerStore";
import { useSessionAttentionStore } from "../stores/sessionAttentionStore";
import { presentSeat } from "./seatPresentation";
import { windowComposerSessions } from "./tearout/dockDrafts";
import { closingTabLabel } from "./closingTabLabel";
import { collectLiveAgentTabs, collectPaneCloseVictims, paneCloseImpactMessage, sessionsWithUnsentDrafts } from "./paneCloseImpact";
import { agentCloseDialogOptions } from "./agentCloseDialog";
import type { PaneCloseTarget } from "./paneClosePreflight";
import { shownName } from "./autoNameOwnership";

export interface PaneCloseConfirmOptions {
  /** Preflight panes hold the selected tabs; distinguish selection from a whole container. */
  targetKind?: PaneCloseTarget["kind"];
  /** Shown in the body when a workspace is closed, so the target is unambiguous. */
  workspaceName?: string;
  /**
   * Only closing the last window quits. Other windows may be offered for recovery.
   */
  peerWindowCount?: number;
  targetLabels?: readonly string[];
  /** A detached window may present its contents as a single pane. */
  closingWindow?: boolean;
  approvedDrafts?: ArtifactDiscardConsent;
  /** The caller's own question already named the unsent drafts, so they alone do not ask again. */
  draftsAccepted?: boolean;
}

// Check every target in one round trip, including a shell before its first monitor tick.
async function checkShellProcesses(refreshProcessFor: string[]) {
  const started = Date.now();
  const command = "get_pty_metadata_snapshot";
  let snapshot: PtyMetadataSnapshot;
  try {
    snapshot = await withTerminalDeadline(invoke<PtyMetadataSnapshot>(command, { refreshProcessFor }), command, 200);
  } catch {
    return usePaneMetadataStore.getState().metadata;
  }
  // Keep this observation local: the close operation rechecks the store for changes after consent.
  const metadata = { ...usePaneMetadataStore.getState().metadata };
  for (const id of refreshProcessFor) {
    const row = snapshot?.[id];
    if (row?.session_id === id && row.process_status === "working" && (row.observed_at ?? 0) >= started
      && row.session_epoch !== undefined && codexRestoreNoticeActive(id, row.session_epoch)
      && !ptyExitConfirmed(id, row.session_epoch)) {
      metadata[id] = { ...metadata[id], processIsShell: false };
    }
  }
  return metadata;
}

export async function confirmPaneClose(
  panes: readonly Pane[],
  scope: "tab" | "pane" | "workspace" | "window",
  options: PaneCloseConfirmOptions = {},
  approvedProcesses?: Set<string>,
): Promise<boolean> {
  const pending = scope === "window" || options.closingWindow
    ? pendingArtifactDiscard(undefined, options.approvedDrafts)
    : scope === "workspace"
      ? pendingArtifactDiscard(panes.flatMap(pane => pane.tabs.map(tab => tab.id)), options.approvedDrafts)
      : undefined;
  const sessions = panes.flatMap(pane => pane.tabs.map(tab => tab.sessionId));
  if (scope === "window" || options.closingWindow) sessions.push(...windowComposerSessions());
  const unsent = sessionsWithUnsentDrafts(sessions, useComposerStore.getState()).length > 0;
  const askForDrafts = unsent && !options.draftsAccepted;
  if (pending && options.targetLabels?.length === 0 && !pending.files && !askForDrafts) return true;
  let { metadata, volatileMetadata } = usePaneMetadataStore.getState();
  let { seatBySession } = useSessionAttentionStore.getState();
  let victims = collectPaneCloseVictims(panes, metadata, volatileMetadata, seatBySession);
  const checkingShells = victims.length === 0 && (scope === "tab" || scope === "pane");
  if (checkingShells) {
    const sessionsToCheck = panes.flatMap(pane => pane.tabs
      .filter(tab => (tab.type === undefined || tab.type === "terminal") && !isDeclaredTab(tab)
        && volatileMetadata?.[tab.sessionId]?.ptyAlive !== false)
      .map(tab => tab.sessionId));
    if (sessionsToCheck.length) {
      metadata = await checkShellProcesses(sessionsToCheck);
      volatileMetadata = usePaneMetadataStore.getState().volatileMetadata;
      seatBySession = useSessionAttentionStore.getState().seatBySession;
      victims = collectPaneCloseVictims(panes, metadata, volatileMetadata, seatBySession);
    }
  }
  // A pane holding nothing live closes unprompted, the way it always has.
  // A workspace never did: it asked every time, and it keeps asking even when
  // no tab looks busy, because the close takes every pane in it.
  if (!pending?.files && !options.targetLabels?.length && !askForDrafts
    && victims.length === 0 && (scope === "pane" || scope === "tab")) return true;

  // Trial labels already include the regular tabs in their original places.
  const paneTabCount = panes.reduce((count, pane) => count + pane.tabs.length, 0);
  const total = options.targetLabels?.length ?? paneTabCount;
  const selectedCount = Math.max(total, paneTabCount);
  const states = new Map<string, string>();
  const now = Date.now();
  // A silent foreground command can have an idle seat without having stopped.
  const agents = collectLiveAgentTabs(panes, metadata, volatileMetadata, seatBySession);
  const agentsOnly = scope === "pane" && agents.length > 0 && agents.length === victims.length;
  for (const { sessionId } of agents) {
    const seat = seatBySession[sessionId];
    if (seat) states.set(sessionId, presentSeat(seat, now).label);
  }
  // An open CLI can be waiting for input or have finished its reply.
  const running = victims.filter(tab => tab.reason === "working" || !states.has(tab.sessionId));
  const mixed = !agentsOnly && running.length > 0 && running.length < total;
  const runningIds = new Set(running.map(tab => tab.sessionId));
  const closingTabs = scope === "tab" ? undefined : options.targetLabels
    ?? panes.flatMap(pane => pane.tabs.map(tab => {
      const label = closingTabLabel(tab, metadata, volatileMetadata);
      const state = selectedCount > 1 && states.get(tab.sessionId);
      if (state) return `${label} · ${state}`;
      return mixed && runningIds.has(tab.sessionId) ? `${label} · 稼働中` : label;
    }));
  let body: string;
  if (scope === "tab" || selectedCount === 1) {
    const tab = victims[0];
    const state = tab && states.get(tab.sessionId);
    if (state) {
      body = scope === "tab" ? `「${tab.label}」（${state}）を閉じますか？` : `「${state}」のタブを閉じますか？`;
    } else if (tab && scope === "tab") {
      body = `「${tab.label}」は稼働中です。このタブを閉じて終了しますか？`;
    } else {
      body = tab && !agentsOnly ? "稼働中のタブが 1 個あります。閉じると終了します。" : "このタブを閉じますか？";
    }
  } else if (agentsOnly) {
    body = `エージェントのタブが ${agents.length} 個あります。対象のタブをまとめて閉じますか？`;
  } else {
    body = running.length
      ? (mixed ? `閉じるタブ ${total} 個のうち、` : "") + paneCloseImpactMessage(running)
      : "開いているタブは、まとめて終了します。";
  }
  const peers = options.peerWindowCount ?? 0;
  const outcome = scope !== "window"
    ? ""
    : peers > 0
      ? `\nこのウィンドウのタブは次回、自動では開きません。「戻す」が出る場合があります。他の ${peers} 個のウィンドウはそのまま使えます。`
      : "\n閉じるときにワークスペースとタブの自動保存を試みます。次回は最後に保存された状態で開き直します。";
  const draftNote = unsent ? "\n未送信の下書きがあります。閉じると消えます。" : "";
  const named = (scope === "workspace" && options.workspaceName
    ? `ワークスペース「${shownName(options.workspaceName)}」\n${body}`
    : `${body}${outcome}`) + draftNote;
  const behindCount = Math.max(0, selectedCount - 1);
  const title = scope === "tab"
    ? "このタブを閉じます"
    : options.targetKind === "tabs"
      ? `選択したタブ ${selectedCount} 個を閉じます`
      : behindCount > 0
        ? `この場所のタブ ${behindCount + 1} 個を閉じます`
        : "このタブを閉じます";

  const message = pending?.files ? named + "\n\n保存していない資料の変更は失われます。\n「" + pending.files + "」" : named;
  const accepted = await confirm(message, {
    ...((scope === "pane" || scope === "tab")
      ? agentCloseDialogOptions(title)
      : {
          title: scope === "window"
            ? peers > 0 ? "このウィンドウを閉じます" : "mycmux を終了します"
            : "このワークスペースを閉じます",
          kind: "warning" as const,
          okLabel: "閉じる",
          cancelLabel: "やめる",
        }),
    ...(closingTabs?.length ? { closingTabs } : {}),
    ...(pending?.files ? { okLabel: "破棄して閉じる", cancelLabel: "戻る" } : {}),
    ...(scope === "window" || options.closingWindow ? { restoreWindow: true } : {}),
  }).catch(() => false);
  if (!accepted || (pending && !pending.accept())) return false;
  // Only the fresh read can add running sessions absent from the caller's initial check.
  if (checkingShells && approvedProcesses) {
    for (const { sessionId } of running) approvedProcesses.add(sessionId);
  }
  return true;
}
