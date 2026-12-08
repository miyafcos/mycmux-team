import { invoke } from "@tauri-apps/api/core";
import type { Pane, PaneTab, Workspace } from "../types";
import { getCurrentSessionEpoch } from "./attachEpoch";
import { codexRestoreNoticeEpoch } from "./codexRestoreLifecycle";
import type { PaneTabConfig, WindowFragment } from "./ipc";
import { isDeclaredTab } from "./tabLifecycle";
import type { ConversationRef, WireAnswer, WireConversationStatus, WireHistoryBoundary, WireHistoryPage } from "./agentWireTypes";

export interface AgentWireBoot {
  runningEnabled: true;
  generation: string;
  /** The dedicated Codex home of the conversation view, for the login guidance. */
  codexHome?: string;
  fixtureUpdateVersion?: string;
}

declare global {
  interface Window {
    __MYCMUX_AGENT_WIRE_BOOT__?: AgentWireBoot;
    __MYCMUX_AGENT_WIRE_DOCUMENT__?: string;
  }
}

export function agentWireTrialBoot(): AgentWireBoot | undefined {
  return globalThis.window?.__MYCMUX_AGENT_WIRE_BOOT__;
}

// Tauri supplies the flag during document initialization, before the React entry points load.
export const trialUiEnabled = agentWireTrialBoot() !== undefined;

export function trialUpdateFixture(profile?: string | null): string | undefined {
  if (import.meta.env.VITE_E2E === "1" && profile === "c2c-wire-e2e") {
    return agentWireTrialBoot()?.fixtureUpdateVersion;
  }
  return undefined;
}

export interface AgentWirePlacement {
  generation: string;
  revision: string;
}

export interface AgentWirePlace {
  workspaceId: string;
  paneId: string;
}

export interface AgentWireTab {
  id: string;
  sessionId: string;
  place: AgentWirePlace;
  kind: string | null;
  declared: boolean;
}

export type TrialCloseScope =
  | { kind: "window" }
  | { kind: "workspace"; workspaceId: string }
  | { kind: "place"; place: AgentWirePlace }
  | { kind: "tabs"; tabIds: string[] }
  | { kind: "trialTab"; tabId: string; allocation: string };

export interface TrialCloseResult {
  operation: string;
  phase: "confirm" | "running" | "waiting" | "partial" | "complete";
  targets: {
    tab: AgentWireTab;
    epoch: string | null;
    result: "untouched" | "waiting" | "stopped" | "refused" | "unconfirmed";
    error: string | null;
  }[];
  trialTabs: string[];
  normalCloseOrder?: string | null;
  supersededSessions?: string[];
  trialTargets: {
    tabId: string;
    allocation: string;
    place: AgentWirePlace;
    result: "untouched" | "waiting" | "stopped" | "refused" | "unconfirmed";
    error: string | null;
  }[];
}

interface TrialDocument {
  proof: string;
}

function getPublicationId(): string | undefined {
  return (globalThis as typeof globalThis & { __MYCMUX_LAYOUT_PUBLICATION_ID__?: string })
    .__MYCMUX_LAYOUT_PUBLICATION_ID__;
}

async function getDocument(): Promise<TrialDocument> {
  const window = globalThis.window;
  const ready = window?.__MYCMUX_AGENT_WIRE_DOCUMENT__;
  if (ready) return { proof: ready };
  return new Promise((resolve, reject) => {
    if (!window) { reject(new Error("trial_document_unconfirmed")); return; }
    const event = "mycmux-agent-wire-document";
    const finish = () => {
      const proof = window.__MYCMUX_AGENT_WIRE_DOCUMENT__;
      if (proof) {
        window.clearTimeout(timeout);
        window.removeEventListener(event, finish);
        resolve({ proof });
      }
    };
    const timeout = window.setTimeout(() => {
      window.removeEventListener(event, finish);
      reject(new Error("trial_document_unconfirmed"));
    }, 5000);
    window.addEventListener(event, finish);
    finish();
  });
}

export const TRIAL_PLACEMENT_EVENT = "mycmux:trial-placement-changed";

let sequence = 0n;

export async function publishTrialWindowFragment(
  fragment: WindowFragment, publicationId: string | undefined,
): Promise<void> {
  const revision = (++sequence).toString();
  const { useWorkspaceListStore, usePaneMetadataStore } = await import("../stores/workspaceStore");
  const current = useWorkspaceListStore.getState().workspaces;
  const metadata = usePaneMetadataStore.getState().metadata;
  const savedCwds = new Map(fragment.workspaces.flatMap(workspace => workspace.panes.flatMap(pane =>
    (pane.tabs ?? []).map(tab => [tab.tab_id, tab.cwd] as const))));
  // The ordinary save/transfer serializer omits transient tabs. Carry only
  // their placement identity, without feeding them into the old saved layout.
  const layout = {
    window_label: fragment.window_label,
    workspaces: current.map(workspace => ({
      id: workspace.id, name: workspace.name,
      panes: workspace.panes.map(pane => ({
        pane_id: pane.id, cwd: pane.cwd ?? pane.tabs.find(tab => tab.id === pane.activeTabId)?.cwd ?? null,
        tabs: pane.tabs.map(tab => ({
          tab_id: tab.id, session_id: tab.sessionId, type: tab.type ?? null,
          lifecycle: isDeclaredTab(tab) ? "declared" : null,
          ephemeral: tab.ephemeral ?? false, agent_id: tab.agentId,
          cwd: savedCwds.get(tab.id) ?? metadata[tab.sessionId]?.cwd ?? tab.cwd ?? pane.cwd,
          agent_kind: tab.agentKind ?? metadata[tab.sessionId]?.agentKind,
          agent_session_id: tab.agentSessionId ?? metadata[tab.sessionId]?.agentSessionId,
          claude_session_id: tab.claudeSessionId ?? metadata[tab.sessionId]?.claudeSessionId,
          agent_account_id: tab.agentAccountId,
          label: tab.label, label_source: tab.labelSource, display_name: tab.displayName,
        })),
      })),
    })),
  };
  const document = await getDocument();
  await invoke("agent_wire_status", {
    request: { action: "publish", document, sequence: revision, fragment, layout, publicationId },
  });
  window.dispatchEvent(new Event(TRIAL_PLACEMENT_EVENT));
}

async function trialClose(request: object): Promise<TrialCloseResult> {
  return invoke("agent_wire_close", {
    request, document: await getDocument(), publicationId: getPublicationId(),
  });
}

export function matchCloseScope(place: AgentWirePlace, tabId: string, scope: TrialCloseScope): boolean {
  switch (scope.kind) {
    case "window": return true;
    case "workspace": return place.workspaceId === scope.workspaceId;
    case "place": return place.workspaceId === scope.place.workspaceId && place.paneId === scope.place.paneId;
    case "tabs": return scope.tabIds.includes(tabId);
    case "trialTab": return false;
  }
}

function wireTab(place: AgentWirePlace, tab: PaneTab): AgentWireTab {
  return { id: tab.id, sessionId: tab.sessionId, place, kind: tab.type ?? null, declared: isDeclaredTab(tab) };
}

function sameTab(left: AgentWireTab, right: AgentWireTab): boolean {
  return left.id === right.id && left.sessionId === right.sessionId && left.kind === right.kind
    && left.declared === right.declared && left.place.workspaceId === right.place.workspaceId
    && left.place.paneId === right.place.paneId;
}

export function wireTabs(workspaces: readonly Workspace[], scope: TrialCloseScope): AgentWireTab[] {
  return workspaces.flatMap(workspace => workspace.panes.flatMap(pane => {
    const place = { workspaceId: workspace.id, paneId: pane.id };
    return pane.tabs.filter(tab => matchCloseScope(place, tab.id, scope)).map(tab => wireTab(place, tab));
  }));
}

export function trialClosePresentation(
  plan: TrialCloseResult, workspaces: readonly Workspace[], scope: TrialCloseScope,
): { panes: Pane[]; targetLabels: string[] } {
  const expected = new Map(plan.targets.map(({ tab }) => [tab.id, tab]));
  const actual = wireTabs(workspaces, scope);
  if (actual.length !== expected.size || actual.some(tab => {
    const reserved = expected.get(tab.id);
    return !reserved || !sameTab(reserved, tab);
  })) throw new Error("trial_close_targets_changed");

  const trialTargets = plan.trialTargets ?? [];
  const panes: Pane[] = [];
  const targetLabels: string[] = [];
  for (const workspace of workspaces) {
    workspace.panes.forEach((pane, index) => {
      const tabs = pane.tabs.filter(tab => expected.get(tab.id)?.place.workspaceId === workspace.id
        && expected.get(tab.id)?.place.paneId === pane.id);
      const trial = trialTargets.filter(({ place }) => place.workspaceId === workspace.id && place.paneId === pane.id);
      const location = workspace.name + " / \u8868\u793a\u5834\u6240 " + (index + 1);
      tabs.forEach(tab => targetLabels.push(location + " / " + (tab.label ?? tab.displayName ?? tab.agentId)));
      trial.forEach((_, index) => targetLabels.push(location + " / Codex \u306e\u4f1a\u8a71 " + (index + 1)));
      if (tabs.length || trial.length) panes.push({ ...pane, tabs });
    });
  }
  if (targetLabels.length !== plan.targets.length + trialTargets.length) throw new Error("trial_close_targets_changed");
  return { panes, targetLabels };
}

export function captureTrialCloseOwners(workspaces: readonly Workspace[]) {
  return new Map(workspaces.flatMap(workspace => workspace.panes.flatMap(pane => pane.tabs.map(tab => [
    tab.id, { tab, attachEpoch: getCurrentSessionEpoch(tab.sessionId) },
  ] as const))));
}

export function stoppedTrialCloseOwners(
  receipt: TrialCloseResult, workspaces: readonly Workspace[],
  before: ReturnType<typeof captureTrialCloseOwners>,
) {
  const stopped = new Map(receipt.targets.filter(row => row.result === "stopped").map(row => [row.tab.id, row]));
  const superseded = new Set(receipt.supersededSessions);
  return workspaces.flatMap(workspace => workspace.panes.flatMap(pane => pane.tabs.flatMap(tab => {
    const row = stopped.get(tab.id);
    const owner = before.get(tab.id);
    const place = { workspaceId: workspace.id, paneId: pane.id };
    if (!row || owner?.tab !== tab || !sameTab(row.tab, wireTab(place, tab))
        || owner.attachEpoch !== getCurrentSessionEpoch(tab.sessionId) || superseded.has(tab.sessionId)) return [];
    const activeEpoch = codexRestoreNoticeEpoch(tab.sessionId);
    if (activeEpoch != null && String(activeEpoch) !== row.epoch) return [];
    return [{ workspace, pane, tab, epoch: row.epoch }];
  })));
}

const closeDraftHolds = new Map<string, () => void>();

function releaseCloseDrafts(operation: string): void {
  closeDraftHolds.get(operation)?.();
  closeDraftHolds.delete(operation);
}

export async function prepareTrialClose(
  scope: TrialCloseScope, tabs: AgentWireTab[], automatic: boolean,
): Promise<TrialCloseResult> {
  const document = await getDocument();
  const publicationId = getPublicationId();
  const { generation, revision, tabs: trials = [] } = await invoke<Omit<TrialPlacement, "closedTab">>("agent_wire_status", {
    request: { action: "placement", document, publicationId },
  });
  const targets = automatic || scope.kind === "tabs" ? [] : trials.filter(trial => scope.kind === "trialTab"
    ? trial.tabId === scope.tabId && trial.allocation === scope.allocation
    : matchCloseScope(trial.place, trial.tabId, scope));
  const release = targets.length
    ? await (await import("../stores/trialConversationStore")).holdTrialDraftsForClose(targets.map(tab => tab.tabId))
    : undefined;
  try {
    const plan = await trialClose({ action: "prepare", placement: { generation, revision }, scope, tabs, automatic });
    if (plan.phase === "confirm" && plan.trialTargets?.some(target =>
      !targets.some(tab => tab.tabId === target.tabId && tab.allocation === target.allocation))) {
      await cancelTrialClose(plan.operation);
      throw new Error("trial_close_targets_changed");
    }
    if (release) {
      if (closeDraftHolds.has(plan.operation)) release();
      else closeDraftHolds.set(plan.operation, release);
    }
    return plan;
  } catch (error) {
    release?.();
    throw error;
  }
}

/** Codex unloads a closed conversation's thread about 30-60 s after the request;
 * Rust waits up to 90 s for that (direct.rs UNLOAD_WAIT). */
const TRIAL_CLOSE_WAIT_MS = 100_000;

export async function confirmTrialClose(operation: string, tabs: AgentWireTab[]): Promise<TrialCloseResult> {
  let receipt = await observeTrialClose(operation);
  if (receipt.phase === "confirm") receipt = await trialClose({ action: "confirm", operation, tabs });
  const running = receipt.phase === "running" || receipt.phase === "waiting"
    ? (receipt.trialTargets ?? []).map(target => target.tabId) : [];
  // The conversations show that they are closing while Codex unloads them (30-60 s).
  const store = running.length ? await import("../stores/trialConversationStore") : undefined;
  store?.markTrialCloseRunning(running, true);
  try {
    const stopWaiting = Date.now() + TRIAL_CLOSE_WAIT_MS;
    while (receipt.phase === "running" || receipt.phase === "waiting") {
      if (Date.now() >= stopWaiting) return receipt;
      await new Promise(resolve => setTimeout(resolve, 75));
      receipt = await trialClose({ action: "observe", operation });
    }
    return receipt;
  } finally {
    store?.markTrialCloseRunning(running, false);
  }
}

export async function cancelTrialClose(operation: string): Promise<void> {
  await trialClose({ action: "cancel", operation });
  releaseCloseDrafts(operation);
  window.dispatchEvent(new Event(TRIAL_PLACEMENT_EVENT));
}

export async function finalizeTrialClose(operation: string): Promise<void> {
  await trialClose({ action: "finalize", operation });
  releaseCloseDrafts(operation);
  window.dispatchEvent(new Event(TRIAL_PLACEMENT_EVENT));
}

export async function observeTrialClose(operation: string): Promise<TrialCloseResult> {
  return trialClose({ action: "observe", operation });
}

export function requireCompleteTrialClose(receipt: TrialCloseResult): void {
  if (receipt.phase !== "complete") {
    const failed = receipt.targets.find(target => target.error !== null)
      ?? receipt.trialTargets.find(target => target.error !== null);
    throw new Error(failed?.error ?? (
      receipt.phase === "partial" ? "trial_close_partial" : "trial_close_unconfirmed"
    ));
  }
}


export interface AgentWireStatus {
  runningEnabled: boolean;
  nextEnabled: boolean | null;
  nextRevision?: string;
  readReason: "enabled" | "disabled" | "missing" | "invalid" | "link" | "unavailable";
  generation: string | null;
}

export interface AgentWireActor {
  document: { proof: string };
  publicationId?: string;
}

export interface AgentWireTabProjection {
  tabId: string;
  allocation: string;
  place: AgentWirePlace;
  activity: "ready" | "sending" | "turning" | "awaitingAnswer" | "closing" | "unknown" | "stopped";
  hasHistory: boolean;
}

export async function agentWireActor(): Promise<AgentWireActor> {
  return { document: await getDocument(), publicationId: getPublicationId() };
}

// The private IDs used here are never inserted into PaneTab or a PTY store.
export interface TrialClosedTab {
  kind?: "trial";
  tabId: string;
  place: AgentWirePlace;
  order: string;
}

export interface TrialRecoveryTab {
  kind: "recovery";
  operation: string;
  order: string;
  snapshot: {
    place: AgentWirePlace;
    workspaceName: string;
    paneIndex: number;
    tabIndex: number;
    insertIndex: number;
    reopenId: string;
    tab: PaneTabConfig;
  };
}

export interface TrialPlacement extends AgentWirePlacement {
  tabs: AgentWireTabProjection[];
  closedTab: TrialClosedTab | TrialRecoveryTab | null;
}

export type TrialStatus = (WireConversationStatus & { draft: string; hasHistory: boolean; verifiedVersion: boolean })
  | { tabId: string; activity: "stopped" | "unknown"; draft: string; hasHistory: boolean };

export interface TrialHistory {
  lease: string;
  pending: boolean;
  boundary?: WireHistoryBoundary;
  page?: WireHistoryPage;
}

async function trialStatus<T>(request: object): Promise<T> {
  return invoke("agent_wire_status", { request: { ...await agentWireActor(), ...request } });
}

export async function readTrialPlacement(): Promise<TrialPlacement> {
  const [placement, closedTab] = await Promise.all([
    trialStatus<Omit<TrialPlacement, "closedTab">>({ action: "placement" }),
    trialStatus<TrialPlacement["closedTab"]>({ action: "closedTab" }),
  ]);
  return { ...placement, closedTab };
}

export function readTrialConversation(tab: string, after?: string): Promise<TrialStatus> {
  return trialStatus({ action: "conversation", tab, after });
}

export function saveTrialDraft(tab: string, draft: string): Promise<void> {
  return trialStatus({ action: "draft", tab, draft });
}

export function acknowledgeAccountDrafts(operation: string, saved: boolean): Promise<void> {
  return trialStatus({ action: "acknowledgeAccountDrafts", operation, saved });
}

export function acknowledgeTrialRecovery(closed: TrialRecoveryTab): Promise<void> {
  return trialStatus({ action: "acknowledgeRecovery", operation: closed.operation,
    order: closed.order, tab: closed.snapshot.reopenId });
}

export function restoreTrialTab(closed: TrialClosedTab, place: AgentWirePlace): Promise<void> {
  return trialStatus({ action: "restoreTab", tab: closed.tabId, order: closed.order, place });
}

export async function startTrialConversation(place: AgentWirePlace, operation: string, existingTab?: string, draft?: string) {
  return invoke<{ tabId?: string; conversation?: ConversationRef; reason?: string }>("agent_wire_start", {
    request: { actor: await agentWireActor(), place, operation, existingTab, draft },
  });
}

export async function sendTrialText(conversation: ConversationRef, operationId: string, text: string) {
  return invoke<{ turnId: string }>("agent_wire_send", {
    request: { actor: await agentWireActor(), send: { conversation, operationId, text } },
  });
}

export async function steerTrialTurn(conversation: ConversationRef, turn: string, text: string) {
  return invoke("agent_wire_steer", { request: { actor: await agentWireActor(), conversation, turn, text } });
}

export async function interruptTrialTurn(conversation: ConversationRef, turn: string) {
  return invoke("agent_wire_interrupt", { request: { actor: await agentWireActor(), conversation, turn } });
}

export async function answerTrialRequest(conversation: ConversationRef, requestId: string, answer: WireAnswer) {
  return invoke("agent_wire_answer", { request: { actor: await agentWireActor(), conversation, requestId, answer } });
}

export async function readTrialHistory(tab: string, lease?: string, position?: string): Promise<TrialHistory> {
  return invoke("agent_wire_history", {
    request: { actor: await agentWireActor(), tab, lease, position, limit: 64 * 1024 },
  });
}
