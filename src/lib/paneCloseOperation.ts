import {
  discardArtifactDrafts, hasDirtyArtifactDrafts, pendingArtifactDiscard, type ArtifactDiscardConsent,
} from "../stores/artifactDraftStore";
import type { Workspace } from "../types";
import { getCurrentSessionEpoch } from "./attachEpoch";
import {
  trialClosePresentation,
  agentWireTrialBoot, cancelTrialClose, confirmFreshTrialClose, finalizeTrialClose,
  captureTrialCloseOwners, prepareTrialClose, stoppedTrialCloseOwners, wireTabs, type TrialCloseScope,
} from "./agentWireProduct";
import type { PaneCloseOwner, PaneCloseTarget } from "./paneClosePreflight";
import { preflightPaneClose } from "./paneClosePreflight";
import { confirmPaneClose } from "./paneCloseConfirmation";
import { beginLayoutOperation, isPreparingLayoutQuit } from "./layoutQuit";
import { collectPaneCloseVictims, sessionsWithUnsentDrafts, type PaneCloseVictim } from "./paneCloseImpact";
import { confirm } from "./appConfirmation";
import { isDeclaredTab } from "./tabLifecycle";
import { killSession } from "./ipc";
import { evictTerminalCache } from "../components/terminal/terminalCache";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import { useWorkspaceLayoutStore } from "../stores/workspaceLayoutStore";
import { usePaneMetadataStore } from "../stores/paneMetadataStore";
import { windowLabel } from "./windowContext";
import { useComposerStore } from "../stores/composerStore";
import { cliKindAtClose, closeContext, pushClosedTab, trackBatchClose, withClosedPaneOrder, type CloseContext } from "../stores/closedPaneStore";
import { beforePaneClose } from "./paneCloseLifecycle";
import { useToastStore } from "../stores/toastStore";
import { useUiStore } from "../stores/uiStore";
import { applyLayoutMutation, type MutationSummary } from "./layoutMutation";
import { getTabDisplayLabel } from "./tabDisplayLabel";
import { paneKindCapabilities, tabNeedsCloseConfirmation } from "./paneKindCapabilities";

export const PANE_CLOSE_TIMEOUT_MS = 10_000;
export type PaneCloseSource = "ui" | "cli";
type KeepReason = "visible" | "unsaved" | "changed";
export interface PaneCloseOptions {
  // Bulk callers retain the existing capability to publish their layout mutation.
  commitBulkLayout?: (workspaces: Workspace[]) => void;
  /** Only bypass the tab flag. Automation cannot discard an actual draft. */
  force?: boolean;
  /** Automatic cleanup must never close a repurposed launcher or an editor. */
  launcherSessionId?: string;
  /** A login notice must not close a replacement in the same tab. */
  loginSessionId?: string;
  /** The caller's question already said that the unsent drafts go with the tab. */
  draftsAccepted?: boolean;
  /** Where the close was asked for; filled in by `closePaneOperation`. */
  closed?: CloseContext;
  /** A new draft matters even after the terminal stops, but simply showing its tab does not. */
  keeps?: (phase: "beforeStop" | "afterStop") => KeepReason | undefined;
}
export interface PaneCloseResult {
  status: "closed" | "needs_confirmation" | "refused" | "cancelled" | "failed" | "pending";
  reason?: "last" | "missing" | "busy" | KeepReason | "unsaved_artifact_draft";
  error?: unknown;
  summary?: MutationSummary;
  closedTabIds?: string[];
  /** A sweep still needs the outcome when the terminal stops after its deadline. */
  settled?: Promise<PaneCloseResult>;
}
interface CloseOperation {
  target: PaneCloseTarget;
  source: PaneCloseSource;
  options: PaneCloseOptions;
  owners: PaneCloseOwner[];
  promise: Promise<PaneCloseResult>;
  phase: "confirming" | "terminating";
  started: Promise<void>;
  startTermination: () => void;
  toastId?: string;
}
const operations = new Map<string, CloseOperation>();
// Keep acknowledged kills only while their tabs remain visible after a partial failure.
const terminatedSessions = new Map<string, string | null | undefined>();

// The caller may time out while killSession is still running. Only the
// operation's own completion releases its editors, including on failure.
function syncClosingSessions(): void {
  const closingSessions = [...operations.values()]
    .filter(op => op.phase === "terminating")
    .flatMap(op => op.owners.map(owner => owner.tab.sessionId));
  useComposerStore.getState().setWindowClosing(windowLabel(), closingSessions);
}

function markTerminating(op: CloseOperation): void {
  // Termination invalidates the live CLI before the close can commit. Keep successful stops across a retry.
  const beforeStop = new Map(op.owners.map(({ tab: { sessionId } }) => [
    sessionId, terminatedSessions.has(sessionId) ? terminatedSessions.get(sessionId) : cliKindAtClose(sessionId),
  ] as const));
  op.options.closed = { from: "button", ...op.options.closed, beforeStop };
  op.phase = "terminating";
  syncClosingSessions();
  op.startTermination();
}

/** A reserved tab must not accept queued input while its close is in flight. */
export function isPaneTabClosing(tabId: string): boolean {
  return [...operations.values()].some(op => op.owners.some(owner => owner.tab.id === tabId));
}

function keyOf(target: PaneCloseTarget): string {
  return target.kind === "tabs" ? `tabs:${[...new Set(target.tabIds)].sort().join("\0")}`
    : `${target.kind}:${target.workspaceId}:${target.paneId}:${target.kind === "tab" ? target.tabId : ""}`;
}
function readPlan(target: PaneCloseTarget, own?: CloseOperation) {
  const reserved = new Set([...operations.values()].filter(op => op !== own).flatMap(op => op.owners.map(owner => owner.tab.id)));
  // Reserve the last remaining target across overlapping async close requests.
  const projected = useWorkspaceListStore.getState().workspaces.map(workspace => ({
    ...workspace,
    panes: workspace.panes.filter(pane => !pane.tabs.length || !pane.tabs.every(tab => reserved.has(tab.id))).map(pane => ({
      ...pane, tabs: pane.tabs.filter(tab => !reserved.has(tab.id)),
    })),
  }));
  const projectedPlan = preflightPaneClose(projected, target);
  if (!projectedPlan.ok) return projectedPlan;
  const live = preflightPaneClose(useWorkspaceListStore.getState().workspaces, target);
  const login = own?.options.loginSessionId;
  if (live.ok && login !== undefined) {
    const tab = live.owners[0]?.tab;
    if (live.owners.length !== 1 || !tab?.ephemeral || tab.sessionId !== login) {
      return { ok: false, reason: "missing" } as const;
    }
  }
  const launcher = own?.options.launcherSessionId;
  if (live.ok && launcher !== undefined) {
    const tab = live.owners[0]?.tab;
    if (live.owners.length !== 1 || tab?.type !== "launcher" || tab.sessionId !== launcher || isDeclaredTab(tab)) {
      return { ok: false, reason: "missing" } as const;
    }
    // A second pane is not a replacement. Discount siblings reserved by another close.
    if (projectedPlan.owners[0].pane.tabs.length < 2) return { ok: false, reason: "last" } as const;
    const composer = useComposerStore.getState();
    if (tab.isDirty || hasDirtyArtifactDrafts([tab.id]) || composer.draftBySession[launcher]
      || composer.dashboardImagesBySession[launcher]?.length || composer.mentionTokensBySession[launcher]?.length
      || composer.pendingBySession[launcher] || composer.paneSendsBySession[launcher]?.length) {
      return { ok: false, reason: "unsaved" } as const;
    }
  }
  return live;
}
type ClosePlan = Extract<ReturnType<typeof preflightPaneClose>, { ok: true }>;
function closeCheck(plan: ClosePlan, approvedProcesses?: ReadonlySet<string>) {
  const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
  return {
    targets: plan.owners.map(({ workspace, pane, tab }) => [workspace.id, pane.id, tab.id, tab.sessionId, tab.type, tab.lifecycle, tab.isDirty]),
    victims: collectPaneCloseVictims(plan.panes, metadata, volatileMetadata)
      .filter(({ sessionId }) => !approvedProcesses?.has(sessionId)),
  };
}

function unsentDrafts(plan: ClosePlan): string[] {
  return sessionsWithUnsentDrafts(plan.owners.map(owner => owner.tab.sessionId), useComposerStore.getState());
}
interface TrialCloseCheck { targets: string; victims: Map<string, PaneCloseVictim["reason"]> }
/** What a trial close would stop, not what it is called (C3 R0): a rename or a new title while the
 * dialog is open must not refuse the close the person agreed to. The default close still compares names. */
function trialCloseCheck(plan: ClosePlan, approvedProcesses?: ReadonlySet<string>): TrialCloseCheck {
  const { targets, victims } = closeCheck(plan, approvedProcesses);
  return {
    targets: JSON.stringify(targets),
    victims: new Map(victims.map(({ sessionId, reason }) => [sessionId, reason])),
  };
}
/** The close grew while the dialog was open: another tab to close, a new session to stop, or an agent
 * that started working. An agent that finished, or a stop that is no longer needed, stops nothing the
 * person did not agree to (C3 R0 third review D). */
function trialCloseGrew(agreed: TrialCloseCheck, current: TrialCloseCheck): boolean {
  if (current.targets !== agreed.targets) return true;
  for (const [sessionId, reason] of current.victims) {
    const before = agreed.victims.get(sessionId);
    if (!before || (before === "agent" && reason === "working")) return true;
  }
  return false;
}
function ownsPty({ tab }: PaneCloseOwner): boolean {
  return paneKindCapabilities(tab).closeEffect === "kill" && !isDeclaredTab(tab);
}
function showFailure(op: CloseOperation, pending: boolean): void {
  // A sweep reports these together. Retrying one here would bypass its next review.
  if (op.toastId || op.options.closed?.from === "sweep") return;
  op.toastId = useToastStore.getState().pushToast(pending
    ? "\u7d42\u4e86\u306e\u5fdc\u7b54\u3092\u5f85\u3063\u3066\u3044\u307e\u3059\u3002\u30bf\u30d6\u306f\u7d50\u679c\u304c\u5c4a\u304f\u307e\u3067\u6b8b\u3057\u307e\u3059\u3002"
    : "\u7d42\u4e86\u3067\u304d\u306a\u304b\u3063\u305f\u305f\u3081\u3001\u30bf\u30d6\u3092\u6b8b\u3057\u307e\u3057\u305f\u3002\u3082\u3046\u4e00\u5ea6\u9589\u3058\u308b\u3053\u3068\u304c\u3067\u304d\u307e\u3059\u3002",
  "error", {
    label: pending ? "\u7d50\u679c\u3092\u78ba\u8a8d" : "\u3082\u3046\u4e00\u5ea6\u9589\u3058\u308b",
    run: () => { void closePaneOperation(op.target, op.source, op.options); },
  });
}

async function approveDocumentDiscards(owners: readonly PaneCloseOwner[], approved: ArtifactDiscardConsent) {
  for (const { tab } of owners) {
    if (!tabNeedsCloseConfirmation(tab) && !hasDirtyArtifactDrafts([tab.id])) continue;
    const pending = pendingArtifactDiscard([tab.id], approved);
    if (!await confirm(`「${getTabDisplayLabel(tab)}」の未保存の変更を破棄してタブを閉じますか？`) || !pending.accept()) {
      return false;
    }
  }
  // An earlier tab could have changed while a later question was open.
  return !hasDirtyArtifactDrafts(owners.map(({ tab }) => tab.id), approved);
}

function automationRefusal(op: CloseOperation, owners: readonly PaneCloseOwner[]): PaneCloseResult | undefined {
  if (op.source !== "cli") return;
  if (hasDirtyArtifactDrafts(owners.map(({ tab }) => tab.id))) {
    return { status: "refused", reason: "unsaved_artifact_draft" };
  }
  if (!op.options.force && owners.some(({ tab }) => tabNeedsCloseConfirmation(tab))) {
    return { status: "needs_confirmation", reason: "unsaved" };
  }
}

async function execute(op: CloseOperation): Promise<PaneCloseResult> {
  let plan = readPlan(op.target, op);
  if (!plan.ok) return { status: "refused", reason: plan.reason };
  const approved: ArtifactDiscardConsent = new Set();
  let draftsAccepted = op.options.draftsAccepted;
  while (true) {
    approved.clear();
    op.owners = plan.owners;
    const refusal = automationRefusal(op, plan.owners);
    if (refusal) return refusal;
    const before = JSON.stringify(closeCheck(plan));
    const approvedProcesses = new Set<string>();
    const warnedDrafts = unsentDrafts(plan);
    if (op.source === "ui") {
      if (!await confirmPaneClose(plan.panes, op.target.kind === "tab" ? "tab" : "pane",
        { targetKind: op.target.kind, draftsAccepted }, approvedProcesses)) return { status: "cancelled" };
      if (!await approveDocumentDiscards(plan.owners, approved)) return { status: "cancelled" };
    }
    const current = readPlan(op.target, op);
    if (!current.ok) return { status: "refused", reason: current.reason };
    // Only a draft that appeared while asking needs a new answer; one that was sent does not.
    const newDraft = op.source === "ui" && unsentDrafts(current).some(id => !warnedDrafts.includes(id));
    if (!newDraft && JSON.stringify(closeCheck(current, approvedProcesses)) === before) { plan = current; break; }
    draftsAccepted = false;
    plan = current;
  }
  op.owners = plan.owners;
  const keep = op.options.keeps?.("beforeStop");
  if (keep) return { status: "refused", reason: keep };
  markTerminating(op);
  const sessions = [...new Set(plan.owners.filter(ownsPty).map(owner => owner.tab.sessionId))];
  const results = await Promise.allSettled(sessions.map(async sessionId => {
    if (!terminatedSessions.has(sessionId)) {
      await killSession(sessionId);
      terminatedSessions.set(sessionId, op.options.closed?.beforeStop?.get(sessionId));
    }
  }));
  const failure = results.find(result => result.status === "rejected");
  if (failure?.status === "rejected") {
    if (op.toastId) { useToastStore.getState().dismissToast(op.toastId); op.toastId = undefined; }
    showFailure(op, false);
    return { status: "failed", error: failure.reason };
  }
  return commitStoppedLayout(op, plan, approved);
}

function commitStoppedLayout(
  op: CloseOperation, plan: Extract<ReturnType<typeof preflightPaneClose>, { ok: true }>,
  approved: ArtifactDiscardConsent, preserveDraft = false, recordUndo = true,
): PaneCloseResult {
  // No await from here through the layout commit: never remove a newly spawned
  // or moved replacement because it reused a tab/pane id while kills were pending.
  const keep = op.options.keeps?.("afterStop");
  if (keep) {
    for (const { tab } of plan.owners) terminatedSessions.delete(tab.sessionId);
    return { status: "refused", reason: keep, closedTabIds: [] };
  }
  if (op.options.launcherSessionId !== undefined) {
    const current = readPlan(op.target, op);
    if (!current.ok) return { status: "refused", reason: current.reason };
  }
  const live = useWorkspaceListStore.getState().workspaces;
  const currentOwners = live.flatMap(workspace => workspace.panes.flatMap(pane => pane.tabs.map(tab => ({ workspace, pane, tab }))));
  const matched = currentOwners.filter(owner => plan.owners.some(original =>
    original.tab.id === owner.tab.id && original.tab.sessionId === owner.tab.sessionId));
  // Keep the entire tab (including all of its drafts) when a new edit
  // arrived during termination. CLI callers never authorize any edit.
  const closing = matched.filter(({ tab }) => !hasDirtyArtifactDrafts([tab.id], approved));
  const keptEdits = closing.length !== matched.length;
  if (keptEdits && op.target.kind !== "tabs" && closing.length === 0) {
    if (op.toastId) useToastStore.getState().dismissToast(op.toastId);
    if (op.source === "ui") notifyKeptEdits();
    return { status: "refused", reason: "unsaved_artifact_draft", closedTabIds: [] };
  }
  const closedTabIds = closing.map(owner => owner.tab.id);
  const layout = useWorkspaceLayoutStore.getState();
  let summary: MutationSummary | undefined;
  const target = op.target;
  if (target.kind === "tabs") {
    const mutation = applyLayoutMutation(live, { kind: "close-tabs", operationId: crypto.randomUUID(), tabIds: closedTabIds }, 0);
    summary = mutation.summary;
    summary.skipped = [...new Set(target.tabIds)].filter(id => !closedTabIds.includes(id));
    if (recordUndo) for (const owner of closing) recordTab(owner, op.options.closed);
    op.options.commitBulkLayout!(mutation.workspaces);
  } else {
    const wholePane = target.kind === "pane" && live.find(w => w.id === target.workspaceId)?.panes.find(p => p.id === target.paneId);
    if (wholePane && wholePane.tabs.every(tab => closedTabIds.includes(tab.id))
      && live.find(w => w.id === target.workspaceId)!.panes.length > 1) {
      beforePaneClose(wholePane, op.options.closed ?? { from: "button" });
      layout.removePaneFromWorkspace(target.workspaceId, target.paneId);
    } else {
      for (const owner of closing) {
        const allowed = preflightPaneClose(useWorkspaceListStore.getState().workspaces, {
          kind: "tab", workspaceId: owner.workspace.id, paneId: owner.pane.id, tabId: owner.tab.id,
        });
        if (!allowed.ok) {
          showFailure(op, false);
          return { status: "failed", error: new Error("Close target changed while termination was pending") };
        }
        if (recordUndo) recordTab(owner, op.options.closed);
        layout.removeTabFromPane(owner.workspace.id, owner.pane.id, owner.tab.id);
      }
    }
  }
  discardArtifactDrafts(closedTabIds);
  const activeSession = useUiStore.getState().activePaneId;
  const remaining = useWorkspaceListStore.getState();
  if (activeSession && closing.some(owner => owner.tab.sessionId === activeSession)
    && !remaining.workspaces.some(workspace => workspace.panes.some(pane => pane.tabs.some(tab => tab.sessionId === activeSession)))) {
    const workspace = remaining.workspaces.find(workspace => workspace.id === remaining.activeWorkspaceId);
    const previousIndex = closing.find(owner => owner.tab.sessionId === activeSession)?.workspace.panes.findIndex(pane => pane.tabs.some(tab => tab.sessionId === activeSession)) ?? 0;
    const nextPane = workspace?.panes[Math.min(Math.max(previousIndex, 0), workspace.panes.length - 1)];
    const nextTab = nextPane?.tabs.find(tab => tab.id === nextPane.activeTabId) ?? nextPane?.tabs[0];
    useUiStore.getState().setActivePaneId(nextTab?.sessionId ?? null);
  }
  for (const owner of closing) {
    const { sessionId } = owner.tab;
    const composer = useComposerStore.getState();
    if (ownsPty(owner)) {
      evictTerminalCache(sessionId);
      if (!preserveDraft) composer.clearDraft(sessionId);
    }
    // Even a Web or unstarted tab can compose an @ batch with images.
    if (composer.dashboardImagesBySession[sessionId]) composer.setDashboardImages(sessionId, []);
    usePaneMetadataStore.getState().removeMetadata(sessionId);
    terminatedSessions.delete(sessionId);
  }
  if (op.toastId) useToastStore.getState().dismissToast(op.toastId);
  if (keptEdits && op.source === "ui") notifyKeptEdits();
  return { status: "closed", closedTabIds, summary };
}

function notifyKeptEdits(): void {
  useToastStore.getState().pushToast("終了を待つ間に編集された資料のタブを残しました。", "warning");
}

function recordTab({ workspace, pane, tab }: PaneCloseOwner, closed?: CloseContext): void {
  if (tab.type === undefined || tab.type === "terminal") pushClosedTab(pane, tab, { workspaceId: workspace.id, workspaceName: workspace.name }, closed);
}

async function observe(op: CloseOperation): Promise<PaneCloseResult> {
  // Confirmation itself has no deadline; an unanswered user prompt never kills.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<PaneCloseResult>(resolve => {
    void op.started.then(() => {
      timer = setTimeout(() => {
        if (op.options.closed?.from === "sweep") resolve({ status: "pending", settled: op.promise });
        else {
          showFailure(op, true);
          resolve({ status: "pending" });
        }
      }, PANE_CLOSE_TIMEOUT_MS);
    });
  });
  try { return await Promise.race([op.promise, timeout]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}


async function executeTrial(op: CloseOperation): Promise<PaneCloseResult> {
  const plan = readPlan(op.target, op);
  if (!plan.ok) return { status: "refused", reason: plan.reason };
  op.owners = plan.owners;
  const target = op.target;
  const scope: TrialCloseScope = target.kind === "pane"
    ? { kind: "place", place: { workspaceId: target.workspaceId, paneId: target.paneId } }
    : { kind: "tabs", tabIds: plan.owners.map(owner => owner.tab.id) };
  const refusal = automationRefusal(op, plan.owners);
  if (refusal) return refusal;
  const tabs = () => wireTabs(useWorkspaceListStore.getState().workspaces, scope);
  const single = target.kind === "tab" && op.source === "ui" ? plan.owners[0]?.tab : undefined;
  const epoch = single && getCurrentSessionEpoch(single.sessionId);
  const prepared = await prepareTrialClose(scope, tabs(), op.source === "cli", single && (() => {
    const current = readPlan(target, op);
    return current.ok && current.owners.length === 1 && current.owners[0].tab === single
      && getCurrentSessionEpoch(single.sessionId) === epoch;
  }), op.options.closed?.from);
  let active = prepared;
  let confirmed = false;
  const approved: ArtifactDiscardConsent = new Set();
  try {
    const agreed = trialCloseCheck(plan);
    const approvedProcesses = new Set<string>();
    const warnedDrafts = unsentDrafts(plan);
    if (op.source === "ui") {
      const presentation = target.kind === "pane" && prepared.trialTargets?.length
        ? trialClosePresentation(prepared, useWorkspaceListStore.getState().workspaces, scope)
        : { panes: plan.panes, targetLabels: undefined };
      if (!await confirmPaneClose(presentation.panes, target.kind === "tab" ? "tab" : "pane",
        { targetKind: target.kind, targetLabels: presentation.targetLabels, draftsAccepted: op.options.draftsAccepted },
        approvedProcesses)) return { status: "cancelled" };
      if (!await approveDocumentDiscards(plan.owners, approved)) return { status: "cancelled" };
    }
    const current = readPlan(op.target, op);
    if (!current.ok || trialCloseGrew(agreed, trialCloseCheck(current, approvedProcesses))) return { status: "refused", reason: "busy" };
    // A draft that appeared while asking was not part of the answer.
    if (op.source === "ui" && unsentDrafts(current).some(id => !warnedDrafts.includes(id))) return { status: "refused", reason: "busy" };
    const changed = automationRefusal(op, current.owners);
    if (changed) return changed;
    let keep = op.options.keeps?.("beforeStop");
    if (keep) return { status: "refused", reason: keep };
    markTerminating(op);
    let owners = captureTrialCloseOwners(useWorkspaceListStore.getState().workspaces);
    // Read for the confirm request, the last step before anything stops.
    const stopTabs = () => {
      keep = op.options.keeps?.("beforeStop");
      if (keep) throw new Error(keep);
      return tabs();
    };
    let receipt: Awaited<ReturnType<typeof confirmFreshTrialClose>>;
    try {
      receipt = await confirmFreshTrialClose(prepared, stopTabs,
        () => prepareTrialClose(scope, tabs(), op.source === "cli", undefined, op.options.closed?.from), fresh => {
          active = fresh;
          owners = captureTrialCloseOwners(useWorkspaceListStore.getState().workspaces);
        });
    } catch (error) {
      if (keep) return { status: "refused", reason: keep };
      throw error;
    }
    confirmed = true;
    const stopped = stoppedTrialCloseOwners(receipt, useWorkspaceListStore.getState().workspaces, owners);
    const complete = receipt.phase === "complete" && stopped.length === receipt.targets.length;
    const terminal = receipt.phase === "partial" || receipt.phase === "complete";
    const next = terminal && stopped.length > 0
      ? withClosedPaneOrder(receipt.normalCloseOrder, () => commitStoppedLayout(op, { ...plan, owners: stopped }, approved, true, complete))
      : undefined;
    if (complete) {
      // The tabs are stopped and gone from the layout: clearing up afterwards cannot make this a failed close.
      await finalizeTrialClose(active.operation)
        .catch(() => finalizeTrialClose(active.operation))
        .catch(error => console.warn("[mycmux] a finished close was not cleared up:", error));
      return next ?? { status: "closed", closedTabIds: [] };
    }
    if (terminal) {
      await cancelTrialClose(active.operation);
      showFailure(op, false);
      return { status: "failed", closedTabIds: next?.closedTabIds, error: receipt };
    }
    showFailure(op, true);
    return { status: "pending", error: receipt };
  } finally {
    if (!confirmed) await cancelTrialClose(active.operation).catch(() => {});
  }
}

async function closeTrialPaneOperation(
  target: PaneCloseTarget, source: PaneCloseSource, options: PaneCloseOptions,
): Promise<PaneCloseResult> {
  if (isPreparingLayoutQuit()) return { status: "refused", reason: "busy" };
  const key = keyOf(target);
  if (operations.has(key) || operations.size > 0) return { status: "refused", reason: "busy" };
  if (target.kind === "tabs" && !options.commitBulkLayout) {
    return { status: "failed", error: new Error("Bulk close requires a layout commit capability") };
  }
  const plan = readPlan(target);
  if (!plan.ok) return { status: "refused", reason: plan.reason };
  const finish = beginLayoutOperation();
  if (!finish) return { status: "refused", reason: "busy" };
  const op: CloseOperation = {
    target, source, options, owners: plan.owners, phase: "confirming",
    started: Promise.resolve(), startTermination: () => {}, promise: Promise.resolve({ status: "pending" }),
  };
  operations.set(key, op);
  try {
    return await executeTrial(op);
  } catch (error) {
    showFailure(op, false);
    return { status: "failed", error };
  } finally {
    operations.delete(key);
    if (op.phase === "terminating") syncClosingSessions();
    finish();
  }
}

/** GUI and explicit CLI closes share the same preflight and commit-after-kill path. */
export async function closePaneOperation(target: PaneCloseTarget, source: PaneCloseSource, options: PaneCloseOptions = {}): Promise<PaneCloseResult> {
  const launcherCleanup = options.launcherSessionId !== undefined;
  if (launcherCleanup && (source !== "ui" || target.kind !== "tab")) return { status: "refused", reason: "missing" };
  const keys = target.kind === "tabs" ? target.tabIds : [target.kind === "tab" ? target.tabId : target.paneId];
  options = { ...options, closed: options.closed ?? closeContext(keys, source === "cli" ? "command" : "button") };
  if (!launcherCleanup && agentWireTrialBoot()) return closeTrialPaneOperation(target, source, options);
  if (isPreparingLayoutQuit()) return { status: "refused", reason: "busy" };
  const key = keyOf(target);
  const existing = operations.get(key);
  if (existing) {
    if (launcherCleanup) return { status: "refused", reason: "busy" };
    // Explicit automation never waits on a GUI prompt already in progress.
    if (source === "cli" && existing.source === "ui" && existing.phase === "confirming") return { status: "refused", reason: "busy" };
    return observe(existing);
  }
  if (target.kind === "tabs" && !options.commitBulkLayout) return { status: "failed", error: new Error("Bulk close requires a layout commit capability") };
  const plan = readPlan(target);
  if (!plan.ok) return { status: "refused", reason: plan.reason };
  const overlap = [...operations.values()].some(op => op.owners.some(owner => plan.owners.some(candidate => candidate.tab.id === owner.tab.id)));
  if (overlap) return { status: "refused", reason: "busy" };
  const finish = beginLayoutOperation()!;
  let startTermination!: () => void;
  const started = new Promise<void>(resolve => { startTermination = resolve; });
  const op: CloseOperation = { target, source, options, owners: plan.owners, phase: "confirming", started, startTermination, promise: Promise.resolve({ status: "pending" }) };
  operations.set(key, op);
  const failed = (error: unknown): PaneCloseResult => {
    showFailure(op, false);
    return { status: "failed", error };
  };
  const release = () => {
    operations.delete(key);
    if (op.phase === "terminating") syncClosingSessions();
    finish();
  };
  if (launcherCleanup) {
    // A launcher has no PTY or conversation to stop. Recheck its identity and
    // drafts in the shared commit path and remove it before the next launch.
    try { return commitStoppedLayout(op, plan, new Set()); }
    catch (error) { return failed(error); }
    finally { release(); }
  }
  op.promise = execute(op).catch(failed).finally(release);
  if (options.closed?.batch) trackBatchClose(options.closed.batch, op.promise);
  return observe(op);
}

export function resetPaneCloseOperationsForTests(): void {
  operations.clear(); terminatedSessions.clear();
  syncClosingSessions();
}
