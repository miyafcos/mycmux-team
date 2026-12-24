import { confirmArtifactDiscard, discardArtifactDrafts, hasDirtyArtifactDrafts, unsavedMoveNotice, type ArtifactDiscardConsent } from "../stores/artifactDraftStore";
import { useToastStore } from "../stores/toastStore";
import type { Pane, PaneTab, Workspace } from "../types";
import type { PaneDragItem, PaneDropZone } from "../stores/paneDragStore";
import type { DetachedPaneOrigin } from "./ipc";
import { detachedOriginForDrag } from "./detachedPane";
import type { Rect } from "./tearout/model";
import type { TearoutRecord } from "./tearout/record";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import { useWorkspaceLayoutStore } from "../stores/workspaceLayoutStore";
import { useComposerStore, type PaneSendTransfer } from "../stores/composerStore";
import { useSessionAttentionStore } from "../stores/sessionAttentionStore";
import { windowLabel } from "./windowContext";
import { canTransferTab } from "./paneKindCapabilities";
import { applyLayoutMutation, layoutStructureRevision } from "./layoutMutation";
import { beginLayoutOperation, isPreparingLayoutQuit } from "./layoutQuit";
import { captureLegacyTearoutSource } from "./tearout/legacySource";
import { LocalTearoutRefusal, localTearoutRefusal } from "./tearout/operation";

export type PaneMoveSource = PaneDragItem | { kind: "workspace"; workspaceId: string; label: string };
export interface SplitMoveDestination {
  kind: "split";
  workspaceId: string;
  paneId: string;
  zone: PaneDropZone;
  /** Minimap commits all selected tabs atomically without selecting or focusing. */
  atomic?: boolean;
}
export interface NativeMoveDestination { kind: "native-window"; gap: Rect; offset: { x: number; y: number } }
export interface WindowMoveDestination { kind: "window"; x?: number; y?: number; detachedFrom?: DetachedPaneOrigin }
export type PaneMoveDestination = SplitMoveDestination | NativeMoveDestination | WindowMoveDestination;
export interface PaneMoveOwner {
  /** Local bundles may have a different source workspace for each tab. */
  workspaceId?: string;
  paneId: string;
  tabId: string;
  sessionId: string;
  type: PaneTab["type"];
  lifecycle: PaneTab["lifecycle"];
  /** Absent means no execution generation has been observed; it is not a guarantee. */
  execution?: { serverEpoch: string; sessionEpoch: number };
}
export interface PaneMoveRequest<D extends PaneMoveDestination = PaneMoveDestination> {
  operationId: string;
  source: PaneMoveSource;
  destination: D;
  requestedBy: { kind: "ui" | "api"; windowLabel: string };
  expected: { windowLabel: string; owners: readonly PaneMoveOwner[] };
}
export type PaneMovePhase = "requested" | "committed" | "received" | "cleaned" | "rolled_back";
export type PaneMoveRefusal = "source_missing" | "not_transferable" | "owner_changed" | "execution_changed" | "invalid_destination" | "stale_revision" | "no_change";
export interface PaneMoveResult {
  operationId: string;
  status: "moved" | "returned" | "refused" | "failed";
  phase: PaneMovePhase;
  receipt: "not_expected" | "pending" | "acknowledged";
  destinationWindow?: string;
  reason?: string;
  error?: unknown;
  /** Recognized ordinary-window rejection before transferring any ownership. */
  refusal?: LocalTearoutRefusal;
}
export interface PaneMoveOptions { record?: TearoutRecord; restoreSource?: () => void; sendTransfer?: PaneSendTransfer }
export interface PaneMoveExecution {
  assertSource: () => void;
  mark: (phase: PaneMovePhase, destinationWindow?: string) => void;
  result: (status: PaneMoveResult["status"], reason?: string) => PaneMoveResult;
}

function sourceOwners(source: PaneMoveSource, workspaces: readonly Workspace[], destination?: PaneMoveDestination):
  { pane: Pane; tab: PaneTab; workspaceId?: string }[] {
  const workspace = workspaces.find(w => w.id === source.workspaceId);
  // A minimap selection can span the local layout. Window transfers still stage
  // and restore one source pane, so only local drops use this broader lookup.
  if (source.kind === "tab-bundle" && destination?.kind === "split") {
    const selected = new Set(source.tabIds);
    const anchorPane = workspace?.panes.find(pane => pane.id === source.paneId);
    if (!selected.has(source.anchorTabId) || !anchorPane?.tabs.some(tab => tab.id === source.anchorTabId)) return [];
    return workspaces.flatMap(ws => ws.panes.flatMap(pane => pane.tabs
      .filter(tab => selected.has(tab.id))
      .map(tab => ({ pane, tab, workspaceId: ws.id }))));
  }
  const panes = source.kind === "workspace" ? workspace?.panes : workspace?.panes.filter(p => p.id === source.paneId);
  return (panes ?? []).flatMap(pane => pane.tabs
    .filter(tab => source.kind === "workspace" || source.kind === "pane"
      || (source.kind === "tab" ? tab.id === source.tabId : source.tabIds.includes(tab.id)))
    .map(tab => ({ pane, tab })));
}

/** All entry points freeze the same ownership and observed execution identity. */
export function createPaneMoveRequest<D extends PaneMoveDestination>(
  source: PaneMoveSource, destination: D, requestedBy: PaneMoveRequest["requestedBy"] = { kind: "ui", windowLabel: windowLabel() },
  operationId: string = crypto.randomUUID(),
): PaneMoveRequest<D> {
  const feed = useSessionAttentionStore.getState();
  return {
    operationId,
    source: source.kind === "tab-bundle" ? { ...source, tabIds: [...source.tabIds] } : { ...source },
    destination,
    requestedBy,
    expected: { windowLabel: windowLabel(), owners: sourceOwners(source, useWorkspaceListStore.getState().workspaces, destination).map(({ pane, tab, workspaceId }) => {
      const epoch = feed.attentionBySession[tab.sessionId]?.sessionEpoch;
      return { ...(workspaceId !== undefined ? { workspaceId } : {}), paneId: pane.id, tabId: tab.id, sessionId: tab.sessionId, type: tab.type, lifecycle: tab.lifecycle,
        ...(feed.serverEpoch !== null && epoch != null ? { execution: { serverEpoch: feed.serverEpoch, sessionEpoch: epoch } } : {}) };
    }) },
  };
}

export function validatePaneMoveRequest(request: PaneMoveRequest): PaneMoveRefusal | null {
  if (request.expected.windowLabel !== windowLabel() || request.requestedBy.windowLabel !== windowLabel()) return "owner_changed";
  const workspaces = useWorkspaceListStore.getState().workspaces;
  const current = sourceOwners(request.source, workspaces, request.destination);
  if (!current.length || !request.expected.owners.length) return "source_missing";
  if (request.source.kind === "tab-bundle" && new Set(request.source.tabIds).size !== current.length) return "source_missing";
  if (current.length !== request.expected.owners.length) return "owner_changed";
  const byTabId = new Map(current.map(owner => [owner.tab.id, owner]));
  const seen = new Set<string>();
  for (const ws of workspaces) for (const pane of ws.panes) for (const tab of pane.tabs) {
    if (!byTabId.has(tab.id)) continue;
    if (seen.has(tab.id)) return "owner_changed";
    seen.add(tab.id);
  }
  const feed = useSessionAttentionStore.getState();
  for (const expected of request.expected.owners) {
    const owner = byTabId.get(expected.tabId);
    if (!owner || owner.pane.id !== expected.paneId || owner.workspaceId !== expected.workspaceId) return "owner_changed";
    if (owner.tab.sessionId !== expected.sessionId || owner.tab.type !== expected.type || owner.tab.lifecycle !== expected.lifecycle) return "execution_changed";
    if (!canTransferTab(owner.tab)) return "not_transferable";
    if (expected.execution && (feed.serverEpoch !== expected.execution.serverEpoch
      || feed.attentionBySession[expected.sessionId]?.sessionEpoch !== expected.execution.sessionEpoch)) return "execution_changed";
  }
  if (request.destination.kind === "native-window" && request.source.kind === "tab-bundle") return "invalid_destination";
  if (request.destination.kind === "split") {
    const destination = request.destination;
    if (request.source.kind === "workspace" || !workspaces.some(w => w.id === destination.workspaceId && w.panes.some(p => p.id === destination.paneId))) return "invalid_destination";
  }
  return null;
}

function executeSplitMove(request: PaneMoveRequest<SplitMoveDestination>, execution: PaneMoveExecution): PaneMoveResult {
  const source = request.source;
  if (source.kind === "workspace") return execution.result("refused", "invalid_destination");
  const destination = request.destination;
  const list = useWorkspaceListStore.getState();
  const before = list.workspaces;
  if (destination.atomic || source.kind === "tab-bundle") {
    const currentRevision = layoutStructureRevision(before);
    const tabIds = request.expected.owners.map(owner => owner.tabId);
    const pane = list.getWorkspace(source.workspaceId)?.panes.find(p => p.id === source.paneId);
    const anchorTabId = source.kind === "tab" ? source.tabId : source.kind === "tab-bundle" ? source.anchorTabId
      : pane?.tabs.some(tab => tab.id === pane.activeTabId) ? pane.activeTabId : tabIds[0];
    const mutation = applyLayoutMutation(before, { kind: "move-tabs", operationId: request.operationId, tabIds, anchorTabId,
      preserveSourcePanes: source.kind === "tab-bundle" && source.surface === "minimap",
      to: destination.zone === "center" ? { workspaceId: destination.workspaceId, paneId: destination.paneId }
        : { workspaceId: destination.workspaceId, split: { paneId: destination.paneId, zone: destination.zone } },
      sourceLayoutRevision: source.sourceLayoutRevision ?? currentRevision }, currentRevision);
    if (mutation.summary.staleRevision) return execution.result("refused", "stale_revision");
    if (mutation.summary.moved.length !== tabIds.length) return execution.result("refused", "no_change");
    list._replaceWorkspaces(mutation.workspaces);
  } else {
    const layout = useWorkspaceLayoutStore.getState();
    if (source.kind === "tab") {
      if (destination.zone === "center") layout.moveTabToPane(source.workspaceId, source.paneId, source.tabId, destination.workspaceId, destination.paneId);
      else layout.moveTabToSplit(source.workspaceId, source.paneId, source.tabId, destination.workspaceId, destination.paneId, destination.zone);
    } else {
      if (destination.zone === "center") layout.movePaneToPane(source.workspaceId, source.paneId, destination.workspaceId, destination.paneId);
      else layout.movePaneToSplit(source.workspaceId, source.paneId, destination.workspaceId, destination.paneId, destination.zone);
    }
    if (useWorkspaceListStore.getState().workspaces === before) return execution.result("refused", "no_change");
  }
  execution.mark("committed");
  return execution.result("moved");
}

export function executePaneMove(request: PaneMoveRequest<SplitMoveDestination>, options?: PaneMoveOptions): PaneMoveResult;
export function executePaneMove(request: PaneMoveRequest<NativeMoveDestination | WindowMoveDestination>, options?: PaneMoveOptions): Promise<PaneMoveResult>;
export function executePaneMove(request: PaneMoveRequest, options?: PaneMoveOptions): PaneMoveResult | Promise<PaneMoveResult>;
/** Common executor; gesture code owns only presentation and logical selection. */
export function executePaneMove(request: PaneMoveRequest, options: PaneMoveOptions = {}): PaneMoveResult | Promise<PaneMoveResult> {
  const owners = request.expected.owners.map(owner => owner.tabId);
  const approvedDrafts: ArtifactDiscardConsent = new Set();
  let guardRequest = request;
  let phase: PaneMovePhase = "requested";
  let receipt: PaneMoveResult["receipt"] = request.destination.kind === "split" ? "not_expected" : "pending";
  let destinationWindow: string | undefined;
  const execution: PaneMoveExecution = {
    assertSource: () => {
      // Recheck after asynchronous handoff steps. A new edit requires a fresh gesture.
      if (request.destination.kind !== "split" && hasDirtyArtifactDrafts(owners, approvedDrafts)) {
        throw new Error("unsaved");
      }
      const reason = validatePaneMoveRequest(guardRequest);
      if (reason) throw new Error(`tearout_source_changed: ${reason}`);
    },
    mark: (next, receiver) => {
      phase = next;
      if (receiver) destinationWindow = receiver;
      if (next === "received" || next === "cleaned") receipt = "acknowledged";
    },
    result: (status, reason) => ({ operationId: request.operationId, status, phase, receipt, destinationWindow, ...(reason ? { reason } : {}) }),
  };
  const reason = isPreparingLayoutQuit() ? "window_quitting" : validatePaneMoveRequest(request);
  if (reason) {
    const result = execution.result("refused", reason);
    return request.destination.kind === "split" ? result : Promise.resolve(result);
  }
  const destination = request.destination;
  if (destination.kind === "split") return executeSplitMove(request as PaneMoveRequest<SplitMoveDestination>, execution);
  return (async () => {
    // Same-window splits keep the editor. For a transfer, do not hold a quit
    // blocker or a pane-send reservation while waiting for a human decision.
    if (hasDirtyArtifactDrafts(owners)) {
      if (!await confirmArtifactDiscard(owners, approvedDrafts)) return execution.result("refused", "unsaved");
      const changed = validatePaneMoveRequest(request);
      if (changed) return execution.result("refused", changed);
    }
    const finish = beginLayoutOperation();
    if (!finish) return execution.result("refused", "window_quitting");
    const sendTransfer = useComposerStore.getState().startPaneSendTransfer(request.expected.owners
      .filter(owner => (owner.type == null || owner.type === "terminal") && owner.sessionId.startsWith("pty-"))
      .map(owner => owner.sessionId));
    let restoreStagedSource: (() => void) | undefined;
    let splitFrom: DetachedPaneOrigin | undefined;
    let restored = false;
    try {
      if (destination.kind === "native-window") {
        const { performNativePaneMove } = await import("./tearout/runtime");
        execution.assertSource();
        const result = await performNativePaneMove(request as PaneMoveRequest<NativeMoveDestination>, execution, { ...options, sendTransfer });
        if (result.status === "moved") discardArtifactDrafts(owners);
        return result;
      }
      const { performWorkspaceWindowMove } = await import("./workspaceTearOut");
      execution.assertSource();
      const { checkTearoutTransferReservation } = await import("./tearout/runtime");
      const pending = localTearoutRefusal() ?? await checkTearoutTransferReservation(request.operationId);
      if (pending) {
        const { TearoutRecord } = await import("./tearout/record");
        const { rejectTearoutStart } = await import("./tearout/refusal");
        return await rejectTearoutStart(options.record ?? new TearoutRecord(request.operationId,
          request.expected.owners[0]?.tabId ?? request.source.workspaceId, windowLabel(), Date.now()), pending);
      }
      // Reservation/import awaits cannot replace the original frozen owners.
      execution.assertSource();
      const original = useWorkspaceListStore.getState().getWorkspace(request.source.workspaceId);
      const dockOrigin = destination.detachedFrom ?? (request.source.kind !== "workspace"
        ? detachedOriginForDrag(original, request.source) : undefined);
      if (dockOrigin) guardRequest = { ...request, destination: { ...destination, detachedFrom: dockOrigin } };
      // A whole, multi-tab pane can carry its workspace identity to the child and back.
      if (original?.panes.length === 1 && request.source.kind === "pane" && !dockOrigin) {
        guardRequest = { ...guardRequest, source: { kind: "workspace", workspaceId: original.id, label: original.name } };
      }
      if (guardRequest.source.kind !== "workspace") {
        const source = guardRequest.source;
        const restore = captureLegacyTearoutSource(source);
        if (!dockOrigin) {
          splitFrom = detachedOriginForDrag(original, { kind: "tab", paneId: source.paneId, tabId: request.expected.owners[0]?.tabId });
        }
        const workspaceId = crypto.randomUUID();
        const workspaceName = `Workspace ${useWorkspaceListStore.getState().workspaces.length + 1}`;
        const layout = useWorkspaceLayoutStore.getState();
        const moveOptions = { activate: false, nameSource: "auto" as const, keepSourceForDock: dockOrigin?.workspace_id === source.workspaceId };
        const moved = source.kind === "tab"
          ? layout.moveTabToNewWorkspace(source.workspaceId, source.paneId, source.tabId, workspaceId, workspaceName, moveOptions)
          : source.kind === "tab-bundle"
            ? layout.moveTabsToNewWorkspace(source.workspaceId, source.paneId, source.tabIds, source.anchorTabId, workspaceId, workspaceName, moveOptions)
            : layout.movePaneToNewWorkspace(source.workspaceId, source.paneId, workspaceId, workspaceName, moveOptions);
        if (!moved) return execution.result("refused", "source_missing");
        restoreStagedSource = () => { restore(workspaceId); restored = true; execution.mark("rolled_back"); };
        const stagedSource = { kind: "workspace" as const, workspaceId, label: workspaceName };
        const staged = sourceOwners(stagedSource, useWorkspaceListStore.getState().workspaces);
        if (staged.length !== request.expected.owners.length) throw new Error("tearout_source_changed: owner_changed");
        // Only our deliberate location change is new. Identity, lifecycle and
        // execution remain the complete original contract, never a fresh pin.
        guardRequest = { ...guardRequest, source: stagedSource, expected: { ...request.expected,
          owners: request.expected.owners.map(owner => ({ ...owner,
            paneId: staged.find(({ tab }) => tab.id === owner.tabId)?.pane.id ?? owner.paneId })) } };
      }
      execution.assertSource();
      const result = await performWorkspaceWindowMove(guardRequest as PaneMoveRequest<WindowMoveDestination>, execution,
        { ...options, restoreSource: restoreStagedSource ?? options.restoreSource, sendTransfer, splitFrom });
      if (result.status === "refused") restoreStagedSource?.();
      if (result.status === "moved") discardArtifactDrafts(owners);
      return result;
    } catch (error) {
      if (restoreStagedSource && !restored && !(error as { notified?: boolean })?.notified) restoreStagedSource();
      if (error instanceof Error && error.message === "unsaved") {
        useToastStore.getState().pushToast(unsavedMoveNotice, "warning");
        return execution.result("refused", "unsaved");
      }
      if (request.destination.kind === "window" && error instanceof LocalTearoutRefusal && error.phase === "moving") {
        return { ...execution.result("refused", "moving"), refusal: error };
      }
      return { ...execution.result("failed", error instanceof Error ? error.message : String(error)), error };
    } finally {
      sendTransfer.finish(false);
      finish();
    }
  })();
}
